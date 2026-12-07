@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo T3 Manager needs Node.js 18 or newer. Get it from https://nodejs.org and run this again.
  pause
  exit /b 1
)
node server.mjs --open %*
pause
