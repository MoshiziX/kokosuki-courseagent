@echo off
chcp 65001 >nul
cd /d "%~dp0"
title KoKoSuKi CourseAgent - Debug Browser

set "EDGE=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=C:\Program Files\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist "%EDGE%" set "EDGE=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if not exist "%EDGE%" (
  echo [ERROR] Edge or Chrome not found. Please install one of them.
  pause
  exit /b 1
)

echo Starting browser with debug port 9222 ...
start "" "%EDGE%" ^
  --remote-debugging-port=9222 ^
  --remote-allow-origins=* ^
  --user-data-dir="%CD%\browser_profile" ^
  --start-maximized ^
  --no-first-run ^
  --no-default-browser-check ^
  --disable-blink-features=AutomationControlled ^
  --disable-background-timer-throttling ^
  --disable-backgrounding-occluded-windows ^
  --disable-renderer-backgrounding ^
  --autoplay-policy=no-user-gesture-required ^
  about:blank

echo Done. Now run the course bot and choose 2.
pause >nul
