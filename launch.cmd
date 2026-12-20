@echo off
setlocal
cd /d "%~dp0"
if errorlevel 1 goto failed
if not exist ".venv\Scripts\python.exe" goto setup

".venv\Scripts\python.exe" -c "import tkinter" >nul 2>&1
if errorlevel 1 goto failed
if not exist ".venv\Scripts\pythonw.exe" goto setup
start "" ".venv\Scripts\pythonw.exe" "%~dp0desktop.py"
exit /b 0

:setup
echo Firefly needs a local Python environment. Run these commands in this folder:
echo.
echo   py -m venv .venv
echo   .venv\Scripts\python.exe -m pip install -r requirements-web.txt
echo.
echo Then double-click launch.cmd again.
pause
exit /b 1

:failed
echo.
echo Firefly could not start. Review the error above.
echo If packages are missing, run:
echo   .venv\Scripts\python.exe -m pip install -r requirements-web.txt
echo If Tk is missing, enable Tcl/Tk in the Windows Python installer.
pause
exit /b 1
