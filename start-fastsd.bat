@echo off
setlocal
set "ROOT=%~dp0"
set "FASTSD=D:\code\FastSD-CPU"
set "SRC=%FASTSD%\tools\source\fastsdcpu-main"
set "PY=%FASTSD%\tools\env\Scripts\python.exe"
if not exist "%ROOT%data" mkdir "%ROOT%data"
set "LOG=%ROOT%data\fastsd-webui.log"

if not exist "%PY%" goto nopython

powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 7860 -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if not errorlevel 1 goto already

set "DEVICE=cpu"
set "GRADIO_SERVER_NAME=127.0.0.1"
set "GRADIO_SERVER_PORT=7860"
set "GRADIO_ANALYTICS_ENABLED=False"
set "PATH=%FASTSD%\tools\env\Lib\site-packages\openvino\libs;%PATH%"

echo [%date% %time%] start FastSD WebUI on 127.0.0.1:7860>>"%LOG%"
cd /d "%SRC%"
if errorlevel 1 goto badcd
"%PY%" src\app.py -w>>"%LOG%" 2>&1
set "FASTSD_EXIT=%errorlevel%"
echo [%date% %time%] exited with %FASTSD_EXIT%>>"%LOG%"
if not "%FASTSD_EXIT%"=="0" pause
exit /b %FASTSD_EXIT%

:already
echo FastSD WebUI is already running: http://127.0.0.1:7860/
timeout /t 3 >nul
exit /b 0

:nopython
echo Cannot find FastSD python: %PY%
pause
exit /b 1

:badcd
echo Cannot enter %SRC%
pause
exit /b 1
