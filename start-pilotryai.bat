@echo off
title PilotryAI - Always-On AI Agent
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo Node.js is not installed on this computer yet.
    echo Please install Node.js 20 or newer from https://nodejs.org/ and run this again.
    pause
    exit /b 1
)

echo Starting PilotryAI...
start "" "http://127.0.0.1:4789"
node src/supervisor.js
