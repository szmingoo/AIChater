@echo off
setlocal
cd /d "%~dp0"
where docker >nul 2>nul
if errorlevel 1 (
  echo Cannot find Docker CLI. Start Docker Desktop first.
  pause
  exit /b 1
)
docker compose up -d
if errorlevel 1 (
  echo docker compose up failed.
  pause
  exit /b 1
)
echo AIChater is starting: http://127.0.0.1:3190/
echo FastSD CPU WebUI (7860) is not in Docker; run start-fastsd.bat to launch it locally.
