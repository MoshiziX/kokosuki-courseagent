@echo off
chcp 65001 >nul
cd /d "%~dp0"
title KoKoSuKi CourseAgent - Self Test

if exist "%~dp0config.local.bat" call "%~dp0config.local.bat"
if not defined NODE set "NODE=node"
"%NODE%" -v >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 18+ from https://nodejs.org
  pause
  exit /b 1
)

echo ========================================
echo   Self test: local demo course
echo   (video -^> next -^> quiz -^> temp save)
echo ========================================
echo.

start "" /min "%NODE%" test\serve.js
timeout /t 2 >nul

"%NODE%" brush_bot.js run --url http://127.0.0.1:8799/course.html --port 9222

echo.
echo Stopping test server ...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr :8799 ^| findstr LISTENING') do taskkill /f /pid %%p >nul 2>&1
pause
