@echo off
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    msg * "Node.js 20 or newer is required to run PilotryAI. Install it from https://nodejs.org/"
    exit /b 1
)

start "" /min powershell -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0scripts\tray.ps1"
