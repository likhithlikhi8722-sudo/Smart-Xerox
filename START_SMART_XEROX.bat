@echo off
title SMART XEROX - Online Print Booking Server
cd /d "%~dp0"
echo.
echo ====================================================
echo   SMART XEROX - Online Print Booking System
echo   Starting server at http://127.0.0.1:3000 ...
echo   Keep this window OPEN while using the website!
echo   Default Shop Owner PIN: 1234
echo ====================================================
echo.
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:3000"
node server.js
pause
