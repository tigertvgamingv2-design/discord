@echo off
title LoL Match Announcer
cd /d "%~dp0"

if not exist node_modules (
  echo Installing dependencies...
  call npm install --no-fund --no-audit
)

:loop
echo [%date% %time%] Starting bot...
node index.js
echo [%date% %time%] Bot stopped. Restarting in 10 seconds (close this window to quit)...
timeout /t 10 /nobreak >nul
goto loop
