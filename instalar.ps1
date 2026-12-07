$ErrorActionPreference = "Stop"
Write-Host "Instalando ClinicFlow..." -ForegroundColor Cyan
npm install
npm run build
Write-Host "Pronto! Inicie com: npm start (http://127.0.0.1:4320)" -ForegroundColor Green
