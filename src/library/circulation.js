'use strict';
// Circulation: issue / return / renew, reservations with hold queue, book requests, students, statistics.
const config = require('../config');
const { transaction } = require('../db');
const { HttpError, nowIso, addDays, isbnVariants } = require('../util');
const { hashPassword } = require('../auth-crypto');

function createCirculation(db, catalogue) {
  const one = (sql, ...p) => { const r = db.prepare(sql).get(...p); return r ? { ...r } : null; };
  const all = (sql, ...p) => db.prepare(sql).all(...p).map((r) => ({ ...r }));

  // ---------- reservations / holds ----------
  /** Places available copies on hold for the oldest waiting reservations of an edition. */
  function allocateHolds(editionId) {
    let allocated = 0;
    for (;;) {
      const res = one("SELECT * FROM reservations WHERE edition_id = ? AND status = 'waiting' ORDER BY created_at, id LIMIT 1", editionId);
      if (!res) break;
      const copy = one("SELECT * FROM copies WHERE edition_id = ? AND status = 'available' ORDER BY id LIMIT 1", editionId);
      if (!copy) break;
      const now = nowIso();
      db.prepare("UPDATE copies SET status = 'on_hold' WHERE id = ?").run(copy.id);
      db.prepare("UPDATE reservations SET status = 'ready', copy_id = ?, ready_at = ?, expires_at = ? WHERE id = ?").run(copy.id, now, addDays(now, config.holdDays), res.id);
      allocated++;
    }
    return allocated;
  }

  function releaseHold(res) {
    if (res.copy_id) {
      db.prepare("UPDATE copies SET status = 'available' WHERE id = ? AND status = 'on_hold'").run(res.copy_id);
      allocateHolds(res.edition_id);
    }
  }

  function expireHolds() {
    const expired = all("SELECT * FROM reservations WHERE status = 'ready' AND expires_at < ?", nowIso());
    if (!expired.length) return 0;
    transaction(db, () => {
      for (const r of expired) {
        db.prepare("UPDATE reservations SET status = 'expired', closed_at = ? WHERE id = ?").run(nowIso(), r.id);
        releaseHold(r);
      }
    });
    return expired.length;
  }

  function reserve(user, editionId) {
    expireHolds();
    if (user.role !== 'student') throw new HttpError(403, 'Only students can place reservations.');
    const ed = catalogue.getEdition(editionId);
    if (!ed.copies.total) throw new HttpError(409, 'The library has no circulating copy of this book to reserve. You can request it instead.');
    if (one("SELECT 1 FROM reservations WHERE user_id = ? AND edition_id = ? AND status IN ('waiting','ready')", user.id, editionId)) {
      throw new HttpError(409, 'You already have an active reservation for this book.');
    }
    if (one('SELECT 1 FROM loans l JOIN copies c ON c.id = l.copy_id WHERE l.user_id = ? AND c.edition_id = ? AND l.returned_at IS NULL', user.id, editionId)) {
      throw new HttpError(409, 'You already have this book on loan.');
    }
    return transaction(db, () => {
      const id = Number(db.prepare('INSERT INTO reservations (edition_id, user_id, created_at) VALUES (?, ?, ?)').run(editionId, user.id, nowIso()).lastInsertRowid);
      allocateHolds(editionId);
      return getReservation(id);
    });
  }

  function getReservation(id) {
    return one(`SELECT r.*, e.title, e.authors, e.cover_url, u.full_name, u.student_id, c.accession_number,
      (SELECT COUNT(*) FROM reservations r2 WHERE r2.edition_id = r.edition_id AND r2.status = 'waiting' AND (r2.created_at < r.created_at OR (r2.created_at = r.created_at AND r2.id < r.id))) + 1 AS queue_position
      FROM reservations r JOIN editions e ON e.id = r.edition_id JOIN users u ON u.id = r.user_id LEFT JOIN copies c ON c.id = r.copy_id WHERE r.id = ?`, id);
  }

  function listReservations({ userId = null, status = 'active' } = {}) {
    expireHolds();
    const where = [];
    const p = [];
    if (userId) { where.push('r.user_id = ?'); p.push(userId); }
    if (status === 'active') where.push("r.status IN ('waiting','ready')");
    else if (status && status !== 'all') { where.push('r.status = ?'); p.push(status); }
    return all(`SELECT r.id FROM reservations r ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.created_at DESC LIMIT 300`, ...p).map((r) => getReservation(r.id));
  }

  function cancelReservation(user, id) {
    const res = one('SELECT * FROM reservations WHERE id = ?', id);
    if (!res) throw new HttpError(404, 'Reservation not found.');
    if (user.role !== 'librarian' && res.user_id !== user.id) throw new HttpError(403, 'You can only cancel your own reservations.');
    if (!['waiting', 'ready'].includes(res.status)) throw new HttpError(409, 'This reservation is no longer active.');
    transaction(db, () => {
      db.prepare("UPDATE reservations SET status = 'cancelled', closed_at = ? WHERE id = ?").run(nowIso(), id);
      releaseHold(res);
    });
    return getReservation(id);
  }

  // ---------- loans ----------
  const LOAN_SELECT = `SELECT l.*, c.accession_number, c.edition_id, e.title, e.authors, e.cover_url, u.full_name, u.student_id, u.department AS student_department
    FROM loans l JOIN copies c ON c.id = l.copy_id JOIN editions e ON e.id = c.edition_id JOIN users u ON u.id = l.user_id`;

  function decorateLoan(l) {
    if (!l) return l;
    const now = Date.now();
    const overdueDays = !l.returned_at && Date.parse(l.due_at) < now ? Math.ceil((now - Date.parse(l.due_at)) / 86400000) : 0;
    return { ...l, overdue: overdueDays > 0, overdueDays, accruedFine: l.returned_at ? l.fine : overdueDays * config.finePerDay };
  }

  function findStudent(identifier) {
    const s = String(identifier || '').trim();
    if (!s) throw new HttpError(422, 'Student ID is required.');
    const u = one("SELECT * FROM users WHERE role = 'student' AND (student_id = ? OR username = ?)", s, s);
    if (!u) throw new HttpError(404, `No student found with ID "${s}".`);
    if (!u.active) throw new HttpError(409, `${u.full_name}'s account is deactivated.`);
    return u;
  }

  function issue({ accessionNumber, studentId }, librarian) {
    expireHolds();
    const acc = String(accessionNumber || '').trim();
    if (!acc) throw new HttpError(422, 'Accession number is required.');
    const copy = one('SELECT c.*, e.title FROM copies c JOIN editions e ON e.id = c.edition_id WHERE c.accession_number = ?', acc);
    if (!copy) throw new HttpError(404, `No physical copy with accession number "${acc}" is registered.`);
    const student = findStudent(studentId);

    let holdRes = null;
    if (copy.status === 'on_hold') {
      holdRes = one("SELECT * FROM reservations WHERE copy_id = ? AND status = 'ready'", copy.id);
      if (!holdRes || holdRes.user_id !== student.id) throw new HttpError(409, 'This copy is on hold for another student\'s reservation.');
    } else if (copy.status !== 'available') {
      throw new HttpError(409, `This copy cannot be issued – its status is "${copy.status.replace('_', ' ')}".`);
    }
    const active = all('SELECT * FROM loans WHERE user_id = ? AND returned_at IS NULL', student.id);
    if (active.length >= config.maxActiveLoans) throw new HttpError(409, `${student.full_name} already has ${active.length} books (limit ${config.maxActiveLoans}).`);
    if (active.some((l) => Date.parse(l.due_at) < Date.now())) throw new HttpError(409, `${student.full_name} has overdue books. Please collect them before issuing new ones.`);
    if (one('SELECT 1 FROM loans l JOIN copies c ON c.id = l.copy_id WHERE l.user_id = ? AND c.edition_id = ? AND l.returned_at IS NULL', student.id, copy.edition_id)) {
      throw new HttpError(409, `${student.full_name} already has a copy of this book.`);
    }

    return transaction(db, () => {
      const now = nowIso();
      const id = Number(db.prepare('INSERT INTO loans (copy_id, user_id, issued_at, due_at, issued_by) VALUES (?, ?, ?, ?, ?)')
        .run(copy.id, student.id, now, addDays(now, config.loanDays), librarian.id).lastInsertRowid);
      db.prepare("UPDATE copies SET status = 'issued' WHERE id = ?").run(copy.id);
      // A loan fulfils the student's reservation (ready hold or still waiting) for this book.
      const res = holdRes || one("SELECT * FROM reservations WHERE user_id = ? AND edition_id = ? AND status IN ('waiting','ready') ORDER BY id LIMIT 1", student.id, copy.edition_id);
      if (res) {
        db.prepare("UPDATE reservations SET status = 'fulfilled', closed_at = ? WHERE id = ?").run(now, res.id);
        if (res.copy_id && res.copy_id !== copy.id) releaseHold(res);
      }
      return decorateLoan(one(`${LOAN_SELECT} WHERE l.id = ?`, id));
    });
  }

  function returnCopy({ accessionNumber }, librarian) {
    const acc = String(accessionNumber || '').trim();
    if (!acc) throw new HttpError(422, 'Accession number is required.');
    const loan = one(`${LOAN_SELECT} WHERE c.accession_number = ? AND l.returned_at IS NULL`, acc);
    if (!loan) throw new HttpError(404, `No active loan found for accession number "${acc}".`);
    return transaction(db, () => {
      const now = nowIso();
      const lateDays = Math.max(0, Math.ceil((Date.parse(now) - Date.parse(loan.due_at)) / 86400000));
      const fine = lateDays * config.finePerDay;
      db.prepare('UPDATE loans SET returned_at = ?, fine = ?, returned_to = ? WHERE id = ?').run(now, fine, librarian.id, loan.id);
      db.prepare("UPDATE copies SET status = 'available' WHERE id = ?").run(loan.copy_id);
      const holds = allocateHolds(loan.edition_id);
      const heldFor = holds ? one("SELECT u.full_name, u.student_id FROM reservations r JOIN users u ON u.id = r.user_id WHERE r.copy_id = ? AND r.status = 'ready'", loan.copy_id) : null;
      return { loan: decorateLoan(one(`${LOAN_SELECT} WHERE l.id = ?`, loan.id)), lateDays, fine, heldFor };
    });
  }

  function renew(user, loanId) {
    const loan = one(`${LOAN_SELECT} WHERE l.id = ?`, loanId);
    if (!loan || loan.returned_at) throw new HttpError(404, 'Active loan not found.');
    if (user.role !== 'librarian' && loan.user_id !== user.id) throw new HttpError(403, 'You can only renew your own loans.');
    if (loan.renewals >= 1) throw new HttpError(409, 'This loan has already been renewed once.');
    if (Date.parse(loan.due_at) < Date.now()) throw new HttpError(409, 'Overdue loans cannot be renewed. Please return the book.');
    if (one("SELECT 1 FROM reservations WHERE edition_id = ? AND status = 'waiting'", loan.edition_id)) throw new HttpError(409, 'Other students are waiting for this book, so it cannot be renewed.');
    db.prepare('UPDATE loans SET due_at = ?, renewals = renewals + 1 WHERE id = ?').run(addDays(loan.due_at, config.loanDays), loanId);
    return decorateLoan(one(`${LOAN_SELECT} WHERE l.id = ?`, loanId));
  }

  function listLoans({ userId = null, status = 'active' } = {}) {
    const where = [];
    const p = [];
    if (userId) { where.push('l.user_id = ?'); p.push(userId); }
    if (status === 'active') where.push('l.returned_at IS NULL');
    else if (status === 'overdue') { where.push('l.returned_at IS NULL AND l.due_at < ?'); p.push(nowIso()); }
    else if (status === 'returned') where.push('l.returned_at IS NOT NULL');
    return all(`${LOAN_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY l.returned_at IS NOT NULL, l.due_at LIMIT 500`, ...p).map(decorateLoan);
  }

  // ---------- book requests ----------
  function createRequest(user, rec, note, guest = {}) {
    if (user && user.role === 'librarian') {
      throw new HttpError(403, 'Book requests are made by public visitors or students. Librarians can add the book to the inventory directly.');
    }
    const avail = catalogue.availabilityFor(rec);
    if (avail.status === 'available') throw new HttpError(409, 'This book is already available in our library.');
    if (avail.status === 'all_issued') throw new HttpError(409, 'The library owns this book – all copies are issued. Please reserve it as a student instead.');

    let userId = null;
    let requesterName = null;
    let requesterContact = null;
    if (user) {
      userId = user.id;
      requesterName = user.full_name;
      requesterContact = user.student_id || user.email || null;
      if (one("SELECT 1 FROM book_requests WHERE user_id = ? AND source = ? AND source_id = ? AND status IN ('pending','approved','ordered')", user.id, rec.source, rec.sourceId)) {
        throw new HttpError(409, 'You have already requested this book.');
      }
    } else {
      requesterName = String(guest.requesterName || '').trim().slice(0, 100);
      requesterContact = String(guest.requesterContact || '').trim().slice(0, 120) || null;
      if (requesterName.length < 2) throw new HttpError(422, 'Please enter your name to submit a book request.');
      if (one("SELECT 1 FROM book_requests WHERE user_id IS NULL AND lower(requester_name) = lower(?) AND source = ? AND source_id = ? AND status IN ('pending','approved','ordered')", requesterName, rec.source, rec.sourceId)) {
        throw new HttpError(409, 'A request with your name is already open for this book.');
      }
    }

    const isbn = rec.isbn13 || rec.isbn10 || null;
    const id = Number(db.prepare(`INSERT INTO book_requests (user_id, requester_name, requester_contact, source, source_id, title, authors, isbn, publisher, publication_year, cover_url, info_link, note)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(userId, requesterName, requesterContact, rec.source, rec.sourceId, rec.title, JSON.stringify(rec.authors || []), isbn, rec.publisher || null,
      rec.publicationYear || rec.firstPublishYear || null, rec.coverUrl || null, rec.infoLink, String(note || '').slice(0, 500) || null).lastInsertRowid);
    return getRequest(id);
  }

  function getRequest(id) {
    const r = one(`SELECT br.*, COALESCE(u.full_name, br.requester_name) AS full_name,
      COALESCE(u.student_id, br.requester_contact, 'Public visitor') AS student_id,
      COALESCE(u.department, 'Public') AS department,
      (br.user_id IS NULL) AS is_public,
      (SELECT COUNT(*) FROM book_requests b2 WHERE b2.source = br.source AND b2.source_id = br.source_id AND b2.status IN ('pending','approved','ordered')) AS demand
      FROM book_requests br LEFT JOIN users u ON u.id = br.user_id WHERE br.id = ?`, id);
    if (r) r.authors = JSON.parse(r.authors || '[]');
    return r;
  }

  function listRequests({ userId = null, status = 'open' } = {}) {
    const where = [];
    const p = [];
    if (userId) { where.push('user_id = ?'); p.push(userId); }
    if (status === 'open') where.push("status IN ('pending','approved','ordered')");
    else if (status && status !== 'all') { where.push('status = ?'); p.push(status); }
    return all(`SELECT id FROM book_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 300`, ...p).map((r) => getRequest(r.id));
  }

  function updateRequest(id, { status, librarianNote }) {
    const r = one('SELECT * FROM book_requests WHERE id = ?', id);
    if (!r) throw new HttpError(404, 'Request not found.');
    const valid = ['pending', 'approved', 'ordered', 'rejected', 'fulfilled'];
    if (status && !valid.includes(status)) throw new HttpError(422, 'Invalid request status.');
    db.prepare('UPDATE book_requests SET status = ?, librarian_note = ?, updated_at = ? WHERE id = ?')
      .run(status || r.status, librarianNote !== undefined ? String(librarianNote).slice(0, 500) : r.librarian_note, nowIso(), id);
    return getRequest(id);
  }

  function cancelRequest(user, id) {
    const r = one('SELECT * FROM book_requests WHERE id = ?', id);
    if (!r) throw new HttpError(404, 'Request not found.');
    if (r.user_id !== user.id && user.role !== 'librarian') throw new HttpError(403, 'You can only withdraw your own requests.');
    if (r.status !== 'pending') throw new HttpError(409, 'Only pending requests can be withdrawn.');
    db.prepare('DELETE FROM book_requests WHERE id = ?').run(id);
    return { deleted: true };
  }

  function requestsForRecord(user, rec) {
    const isbns = isbnVariants(rec.isbn10, rec.isbn13);
    const conds = ['(source = ? AND source_id = ?)'];
    const p = [rec.source, rec.sourceId];
    if (isbns.length) { conds.push(`isbn IN (${isbns.map(() => '?').join(',')})`); p.push(...isbns); }
    const rows = all(`SELECT id, user_id, status FROM book_requests WHERE status IN ('pending','approved','ordered') AND (${conds.join(' OR ')})`, ...p);
    return { openRequests: rows.length, mine: user ? rows.find((r) => r.user_id === user.id) || null : null };
  }

  // ---------- students ----------
  function studentRow(u) {
    if (!u) return null;
    const { password_hash, ...rest } = u;
    return rest;
  }

  function createStudent(input) {
    const s = (v) => String(v == null ? '' : v).trim();
    const data = { fullName: s(input.fullName), studentId: s(input.studentId), department: s(input.department), email: s(input.email), phone: s(input.phone), password: String(input.password || '') };
    if (!data.fullName || !data.studentId || !data.department) throw new HttpError(422, 'Full name, student ID and department are required.');
    if (!/^[A-Za-z0-9\-/_.]{3,30}$/.test(data.studentId)) throw new HttpError(422, 'Student ID must be 3–30 letters, digits or - / _ .');
    if (data.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) throw new HttpError(422, 'Please enter a valid email address.');
    if (data.password.length < 6) throw new HttpError(422, 'Password must be at least 6 characters.');
    if (one('SELECT 1 FROM users WHERE student_id = ? OR username = ?', data.studentId, data.studentId)) throw new HttpError(409, 'A student with this ID already exists.');
    const id = Number(db.prepare("INSERT INTO users (username, password_hash, role, full_name, email, student_id, department, phone) VALUES (?, ?, 'student', ?, ?, ?, ?, ?)")
      .run(data.studentId, hashPassword(data.password), data.fullName, data.email || null, data.studentId, data.department, data.phone || null).lastInsertRowid);
    return studentRow(one('SELECT * FROM users WHERE id = ?', id));
  }

  function listStudents(search = '') {
    const like = `%${search.toLowerCase()}%`;
    return all(`SELECT u.*, (SELECT COUNT(*) FROM loans l WHERE l.user_id = u.id AND l.returned_at IS NULL) AS active_loans,
      (SELECT COUNT(*) FROM loans l WHERE l.user_id = u.id AND l.returned_at IS NULL AND l.due_at < ?) AS overdue_loans
      FROM users u WHERE u.role = 'student' AND (? = '' OR lower(u.full_name) LIKE ? OR lower(u.student_id) LIKE ? OR lower(u.department) LIKE ?)
      ORDER BY u.full_name COLLATE NOCASE LIMIT 500`, nowIso(), search, like, like, like).map(studentRow);
  }

  function getStudent(id) {
    const u = one("SELECT * FROM users WHERE id = ? AND role = 'student'", id);
    if (!u) throw new HttpError(404, 'Student not found.');
    return { ...studentRow(u), loans: listLoans({ userId: id, status: 'all' }), reservations: listReservations({ userId: id, status: 'all' }), requests: listRequests({ userId: id, status: 'all' }) };
  }

  function updateStudent(id, input) {
    const u = one("SELECT * FROM users WHERE id = ? AND role = 'student'", id);
    if (!u) throw new HttpError(404, 'Student not found.');
    const next = {
      full_name: input.fullName !== undefined ? String(input.fullName).trim() : u.full_name,
      department: input.department !== undefined ? String(input.department).trim() : u.department,
      email: input.email !== undefined ? String(input.email).trim() || null : u.email,
      phone: input.phone !== undefined ? String(input.phone).trim() || null : u.phone,
      active: input.active !== undefined ? (input.active ? 1 : 0) : u.active,
    };
    if (!next.full_name || !next.department) throw new HttpError(422, 'Full name and department are required.');
    db.prepare('UPDATE users SET full_name = ?, department = ?, email = ?, phone = ?, active = ? WHERE id = ?').run(next.full_name, next.department, next.email, next.phone, next.active, id);
    if (!next.active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    if (input.password) {
      if (String(input.password).length < 6) throw new HttpError(422, 'Password must be at least 6 characters.');
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(input.password), id);
    }
    return getStudent(id);
  }

  // ---------- dashboard ----------
  function stats(user) {
    expireHolds();
    const n = (sql, ...p) => db.prepare(sql).get(...p).n;
    if (!user) {
      return {
        titles: n('SELECT COUNT(*) AS n FROM editions'),
        copies: n("SELECT COUNT(*) AS n FROM copies WHERE status IN ('available','issued','on_hold')"),
        available: n("SELECT COUNT(*) AS n FROM copies WHERE status = 'available'"),
      };
    }
    if (user.role === 'librarian') {
      return {
        titles: n('SELECT COUNT(*) AS n FROM editions'),
        copies: n("SELECT COUNT(*) AS n FROM copies WHERE status IN ('available','issued','on_hold')"),
        available: n("SELECT COUNT(*) AS n FROM copies WHERE status = 'available'"),
        issued: n("SELECT COUNT(*) AS n FROM copies WHERE status = 'issued'"),
        onHold: n("SELECT COUNT(*) AS n FROM copies WHERE status = 'on_hold'"),
        overdue: n('SELECT COUNT(*) AS n FROM loans WHERE returned_at IS NULL AND due_at < ?', nowIso()),
        students: n("SELECT COUNT(*) AS n FROM users WHERE role = 'student' AND active = 1"),
        openRequests: n("SELECT COUNT(*) AS n FROM book_requests WHERE status IN ('pending','approved','ordered')"),
        activeReservations: n("SELECT COUNT(*) AS n FROM reservations WHERE status IN ('waiting','ready')"),
        recentLoans: listLoans({ status: 'all' }).slice(0, 8),
      };
    }
    return {
      loans: listLoans({ userId: user.id, status: 'active' }),
      reservations: listReservations({ userId: user.id, status: 'active' }),
      requests: listRequests({ userId: user.id, status: 'open' }),
      history: listLoans({ userId: user.id, status: 'returned' }).slice(0, 10),
    };
  }

  return {
    allocateHolds, expireHolds, reserve, listReservations, cancelReservation,
    issue, returnCopy, renew, listLoans,
    createRequest, listRequests, updateRequest, cancelRequest, requestsForRecord,
    createStudent, listStudents, getStudent, updateStudent, stats,
    myReservationFor: (userId, editionId) => one("SELECT * FROM reservations WHERE user_id = ? AND edition_id = ? AND status IN ('waiting','ready')", userId, editionId),
  };
}

module.exports = { createCirculation };
