@echo off
echo ====================================================
echo NotebookLM Auto Flashcard Engine
echo ====================================================
echo Installing dependencies (if needed)...
call npm install --no-audit --no-fund
echo.
echo Starting Server on Port 8005...
start http://localhost:8005
node server.js
pause
