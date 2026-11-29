@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js bulunamadi. https://nodejs.org adresinden LTS surumunu kurup tekrar dene.
  pause
  exit /b
)
echo Blackjack baslatiliyor... Bu pencereyi kapatirsan site de kapanir.
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3000"
node server\server.js
pause
