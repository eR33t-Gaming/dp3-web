@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..\..\..") do set "REPO_ROOT=%%~fI"

set "NODE_EXE=node"
where node >nul 2>nul
if errorlevel 1 (
  if exist "%USERPROFILE%\nodejs\node.exe" (
    set "NODE_EXE=%USERPROFILE%\nodejs\node.exe"
  ) else (
    echo [DP3 Desktop] Node.js 22+ is required. Install Node.js or add it to PATH. 1>&2
    exit /b 1
  )
)

set "DIST_CLI=%REPO_ROOT%\apps\desktop\dist\cli.js"
set "SRC_CLI=%REPO_ROOT%\apps\desktop\src\cli.ts"
set "TSX_CLI=%REPO_ROOT%\node_modules\tsx\dist\cli.mjs"

if exist "%DIST_CLI%" (
  "%NODE_EXE%" "%DIST_CLI%" %*
  exit /b %ERRORLEVEL%
)

if exist "%TSX_CLI%" (
  "%NODE_EXE%" "%TSX_CLI%" "%SRC_CLI%" %*
  exit /b %ERRORLEVEL%
)

echo [DP3 Desktop] Build not found. Run "npm run build" in "%REPO_ROOT%" first. 1>&2
exit /b 1
