@echo off
setlocal
set "SCRIPT=%~dp0jeongu-update.ps1"
echo Running JeonGu updater...
echo.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
set "RC=%ERRORLEVEL%"
echo.
if "%RC%"=="0" (
  echo JeonGu update finished successfully.
) else (
  echo JeonGu update FAILED ^(exit code %RC%^).
)
if not defined JEONGU_UPDATE_NO_PAUSE (
  echo.
  pause
)
exit /b %RC%
