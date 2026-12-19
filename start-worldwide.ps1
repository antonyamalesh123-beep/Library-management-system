# Starts Smart Library (0.0.0.0:3000) + a public worldwide HTTPS link via Cloudflare Quick Tunnel.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$cf = Get-Command cloudflared -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (-not $cf) { $cf = "$env:LOCALAPPDATA\cloudflared\cloudflared.exe" }
if (-not (Test-Path $cf)) {
  Write-Error "cloudflared.exe not found. Download it to $env:LOCALAPPDATA\cloudflared\cloudflared.exe or install Cloudflare.cloudflared."
}

$server = Start-Process -FilePath node -ArgumentList 'server.js' -WorkingDirectory $PSScriptRoot -PassThru
Write-Host "Started Smart Library server (PID $($server.Id)) on http://0.0.0.0:3000"
Write-Host "Opening worldwide HTTPS link (press Ctrl+C to stop both)..."
try {
  & $cf tunnel --url http://127.0.0.1:3000 --no-autoupdate
} finally {
  if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force }
}
