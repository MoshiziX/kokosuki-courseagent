@echo off
chcp 65001 >nul
cd /d "%~dp0"
title KoKoSuKi CourseAgent

if exist "%~dp0config.local.bat" call "%~dp0config.local.bat"
if not defined NODE set "NODE=node"
"%NODE%" -v >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 18+ from https://nodejs.org
  pause
  exit /b 1
)

"%NODE%" brush_bot.js menu
if errorlevel 1 pause
