@echo off
chcp 65001 >nul
cd /d "%~dp0"
title KoKoSuKi CourseAgent - Console

if exist "%~dp0config.local.bat" call "%~dp0config.local.bat"
if not defined NODE set "NODE=node"
"%NODE%" -v >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 18+ from https://nodejs.org
  pause
  exit /b 1
)

echo ========================================
echo   KoKoSuKi CourseAgent Console
echo   http://127.0.0.1:8788
echo ========================================
echo.

start "" http://127.0.0.1:8788
"%NODE%" server.js
pause
