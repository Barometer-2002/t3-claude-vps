@echo off
setlocal
where /q pwsh.exe
if errorlevel 1 (
  echo PowerShell 7 is required. Install pwsh.exe and see docs\SETUP.md.
  pause
  exit /b 1
)
pwsh.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0uninstall.ps1" %*
set "result=%ERRORLEVEL%"
pause
exit /b %result%
