# Smart Library Management System (Library Website)

A responsive web application for **real-time Global Book Discovery** powered by **Google Books** and **Open Library**, paired with genuine physical library inventory lookup.

## Live Public Website (GitHub Pages)

- **Public URL:** https://antonyamalesh123-beep.github.io/Library-management-system/
- **Repository:** https://github.com/antonyamalesh123-beep/Library-management-system

### What Works Live in the Public GitHub Pages Version
- **Global Book Finder (`#/discover`):** Live search directly from the browser against Google Books (primary) and Open Library (supplementary/fallback), with ISBN lookup, publication year presets/custom ranges, 35+ language filters (including Tamil, English, Hindi, Malayalam, Telugu, Kannada, Sanskrit, etc.), live suggestions, pagination, and full bibliographic detail pages.
- **Physical Library Inventory (`#/catalogue`):** Search and browse the library's genuine imported books and physical copy shelf/rack locations exported into the sanitized public snapshot ([inventory-snapshot.json](inventory-snapshot.json)), with live availability badges (`Available in Our Library`, `Not Available in Our Library`, `Availability needs verification`).
- **Mobile & Desktop Responsive:** Hash-based navigation (`#/discover`, `#/catalogue`, etc.) and responsive card/table layouts across phones, tablets, laptops, and desktops.

### Static Hosting Limitations (GitHub Pages)
GitHub Pages hosts static HTML/CSS/JS files only and cannot run the Node.js + SQLite backend server (`server.js` + `node:sqlite`):
- **Librarian Login**, **Student Sign-In / Registration**, **Issue / Return / Renew Circulation**, **Reservations**, **Student Management**, and **Shared Book Requests** require a running backend server and are clearly marked as unavailable in static GitHub Pages mode (no fake login or exposed credentials).
- To enable full backend features, run the Node.js server locally (`npm start`) or connect an external backend API via `window.__API_BASE__` / `<meta name="api-base">`.

---

## Automatic Deployment (GitHub Actions)

Every push to the `main` branch triggers [.github/workflows/deploy-pages.yml](.github/workflows/deploy-pages.yml):
1. Runs `npm test` (`node --test test/library.test.js`).
2. Runs `npm run build` ([scripts/build-pages.js](scripts/build-pages.js)) to build `./dist` with relative paths, static browser catalog adapter (`public/static-adapter.js`), and the sanitized physical inventory (`data/inventory.json`).
3. Deploys `./dist` to GitHub Pages.

---

## How to Update & Maintain This Website

1. **If you register new physical books in your local SQLite database (`data/library.db`):**
   Refresh the sanitized public inventory snapshot (exports only book metadata and shelf/rack copy details — never users or passwords):
   ```bash
   npm run export:inventory
   ```
2. **Test and verify the static production build locally:**
   ```bash
   npm test
   npm run build
   ```
3. **Commit and push to `main`:**
   ```bash
   git add -A
   git commit -m "Update Library Website"
   git push origin main
   ```
4. GitHub Actions automatically rebuilds and updates https://antonyamalesh123-beep.github.io/Library-management-system/.

---

## Running the Full Local Node.js + SQLite Server (Optional)

Requires **Node.js 22.5+**:

```bash
# Optional: copy .env.example to .env and configure LIBRARIAN_USERNAME / LIBRARIAN_PASSWORD / GOOGLE_BOOKS_API_KEY
node server.js
```

Then open **http://localhost:3000/**.
