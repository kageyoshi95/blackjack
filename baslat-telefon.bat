@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js bulunamadi. https://nodejs.org adresinden LTS surumunu kurup tekrar dene.
  pause
  exit /b
)
set HOST=0.0.0.0
echo.
echo ===== TELEFONDAN OYNAMAK ICIN =====
echo Telefon ve bilgisayar AYNI Wi-Fi aginda olmali.
echo Telefonun tarayicisinda su adreslerden birini ac (genelde 192.168 ile baslayani):
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4"') do for /f "tokens=* delims= " %%b in ("%%a") do echo     http://%%b:3000
echo.
echo Windows guvenlik duvari soru sorarsa "Ozel aglar" icin IZIN VER de.
echo Bilgisayarda ise http://localhost:3000 adresini ac.
echo Bu pencereyi kapatirsan site de kapanir. Halka acik Wi-Fi'da (kafe, otel) kullanma.
echo =====================================
echo.
node server\server.js
pause
