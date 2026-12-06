@echo off
setlocal
cd /d "%~dp0.." || exit /b 1
set "PATH=%CD%\..\bin;%CD%\node_modules\.bin;%PATH%"
call vp.cmd run dev:desktop --home-dir "%CD%\..\desktop-profile" --no-seed
exit /b %ERRORLEVEL%
