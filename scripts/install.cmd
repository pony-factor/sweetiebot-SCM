@echo off
setlocal
set "PYTHONUTF8=1"
set "PYTHONDONTWRITEBYTECODE=1"
if not defined SWEETIEBOT_PYTHON set "SWEETIEBOT_PYTHON=python"
"%SWEETIEBOT_PYTHON%" "%~dp0install.py" %*
set "result=%ERRORLEVEL%"
if "%~1"=="" pause
exit /b %result%
