@echo off
setlocal DisableDelayedExpansion
set "runtime=node"
if defined CI goto dispatch
if exist .git\ goto dispatch
if not exist .git goto dispatch

rem A Vite+ fallback can download Node even for --version. Inspect metadata without starting it.
set "runtime="
for /f "usebackq delims=" %%N in (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoLogo -NoProfile -NonInteractive -Command ^
  "$pin = (Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json).engines.node;" ^
  "if ($pin -notmatch '^\d+\.\d+\.\d+$') { exit 1 };" ^
  "$paths = @(Join-Path $env:LOCALAPPDATA ('vite-plus\data\js_runtime\node\' + $pin + '\node.exe')) + @( (Get-Command node.exe -All -CommandType Application -ErrorAction SilentlyContinue).Source );" ^
  "foreach ($path in $paths) { if (!$path) { continue }; $file = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue;" ^
  "if ($file.VersionInfo.ProductName -eq 'Node.js' -and $file.VersionInfo.FileVersion -eq $pin -and !(Test-Path -LiteralPath (Join-Path $file.DirectoryName 'node.shim'))) { $file.FullName; exit 0 } }"`) do set "runtime=%%N"
if not defined runtime (
  echo No installed Node matching package.json. Check the pinned runtime and PATH. Nothing was downloaded. 1>&2
  exit /b 1
)
if not exist "%runtime%" exit /b 1

:dispatch
if "%~1"=="node" (
  setlocal EnableDelayedExpansion
  echo(!runtime!
  exit /b 0
)
if "%~1"=="setup" goto setup
if not "%~1"=="dev" exit /b 2
rem A missing label exits the batch context but runs the right side of ||, avoiding a Ctrl+C prompt.
endlocal & goto #_undefined_# 2>NUL || "%runtime%" scripts/run-with-dependencies.ts run dev
:setup
endlocal & goto #_undefined_# 2>NUL || "%runtime%" scripts/setup-worktree.ts
