@echo off
setlocal
title Spid3r Studio
cd /d "%~dp0"

rem ============================================================
rem  Spid3r Studio launcher - double-click to open the IDE.
rem
rem  What it does:
rem    1. picks a Node runtime (bundled node\ first, then PATH)
rem    2. builds the UI once if it has never been built
rem    3. reports a quick health check (node, spid3r toolchain, UI)
rem    4. starts the bridge and opens the IDE in your browser
rem
rem  Set SPID3R_NO_BROWSER=1 to skip opening the browser
rem  (useful for scripts and tests).
rem ============================================================

set "APP_URL=http://127.0.0.1:5178"

rem ---- 1. pick a Node runtime --------------------------------------
set "NODE_EXE="
if exist "%~dp0node\node.exe" set "NODE_EXE=%~dp0node\node.exe"
if not defined NODE_EXE (
    where node >nul 2>nul && set "NODE_EXE=node"
)
if not defined NODE_EXE (
    echo.
    echo  [X] Node.js was not found.
    echo      - install Node 22 from https://nodejs.org , or
    echo      - copy the portable package's node\ folder next to this file.
    echo.
    pause
    exit /b 1
)
for /f "delims=" %%v in ('"%NODE_EXE%" -v') do set "NODE_VER=%%v"
echo  [OK] Node %NODE_VER% - %NODE_EXE%

rem ---- 2. the UI: build once if missing ----------------------------
if exist "dist\index.html" (
    echo  [OK] UI bundle found ^(dist\^)
) else (
    where npm >nul 2>nul
    if errorlevel 1 (
        echo  [X] dist\index.html is missing and npm was not found.
        echo      Run "npm install" and "npm run build" once, then retry.
        echo.
        pause
        exit /b 1
    )
    echo  [..] UI not built yet - building once, this takes a moment...
    call npm run build
    if errorlevel 1 (
        echo  [X] Build failed - see the errors above.
        echo.
        pause
        exit /b 1
    )
    echo  [OK] UI built
)

rem ---- 3. quick health checks --------------------------------------
where spid3r >nul 2>nul
if errorlevel 1 (
    echo  [!] spid3r toolchain not on PATH - language features, Run and
    echo      Build need it. AI features still work. Set SPID3R_BIN if it
    echo      lives elsewhere.
) else (
    echo  [OK] spid3r toolchain found
)

rem ---- 4. already running? just open the window --------------------
rem  A listener that answers HTTP 200 with an empty or unparsable body is a
rem  wedged bridge, not a healthy one. Treating it as healthy would silently
rem  keep an OLD build alive (one that may not know your current model
rem  selection) and the AI pane would report "the bridge is not running"
rem  while start.bat cheerfully says "already running". So require the real
rem  JSON contract: ok:true plus a pid.
powershell -NoProfile -NonInteractive -Command "try { $r = Invoke-RestMethod -Uri '%APP_URL%/api/info' -TimeoutSec 3; if ($r.ok -and $r.pid) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
if not errorlevel 1 (
    echo  [OK] Bridge already running on %APP_URL% ^(pid answered^)
    if "%SPID3R_NO_BROWSER%"=="1" exit /b 0
    start "" "%APP_URL%"
    echo  [..] Opening the IDE in your browser...
    timeout /t 2 /nobreak >nul
    exit /b 0
)
echo  [!] No healthy bridge is answering %APP_URL%.
echo      If another Spid3r Studio window or a leftover node process is
echo      holding the port, close it first - otherwise the start below
echo      will fail with "port in use".
echo.

rem ---- 5. start the bridge -----------------------------------------
echo  [..] Starting bridge on %APP_URL% ...
echo.
if "%SPID3R_NO_BROWSER%"=="1" goto :run
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start "" %APP_URL%"

:run
"%NODE_EXE%" server\bridge.js
set "EXIT_CODE=%errorlevel%"

rem The bridge only exits when it cannot start or the window is closing.
if not "%EXIT_CODE%"=="0" (
    echo.
    echo  [X] Bridge stopped with code %EXIT_CODE%.
    echo      Common causes: port 5178 in use ^(close the other Spid3r Studio
    echo      window^), or a firewall prompt was cancelled.
    echo.
    pause
)
exit /b %EXIT_CODE%
