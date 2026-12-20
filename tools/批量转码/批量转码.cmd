@echo off
chcp 65001 >nul
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0_internal\batch-convert.ps1" %*
set "RC=%ERRORLEVEL%"
echo.
pause
exit /b %RC%
