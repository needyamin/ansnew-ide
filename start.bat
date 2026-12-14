@echo off
setlocal
title ANSNEW IDE
cd /d "%~dp0"

rem ============================================================
rem  ANSNEW IDE launcher - double-click to open the IDE.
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

if not defined PORT set "PORT=5178"
set "APP_URL=http://127.0.0.1:%PORT%"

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

rem ---- 2. dependencies & UI bundle ---------------------------------
if not exist "node_modules\" (
    where npm >nul 2>nul
    if errorlevel 1 (
        echo  [X] node_modules\ is missing and npm was not found.
        echo      Install Node/npm and run "npm install" once, then retry.
        echo.
        pause
        exit /b 1
    )
    echo  [..] node_modules\ not found - installing dependencies...
    call npm install
    if errorlevel 1 (
        echo  [X] npm install failed - see the errors above.
        echo.
        pause
        exit /b 1
    )
    echo  [OK] Dependencies installed
)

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
set "SPID3R_FOUND="
if defined SPID3R_BIN (
    if exist "%SPID3R_BIN%" (
        echo  [OK] spid3r toolchain configured via SPID3R_BIN ^(%SPID3R_BIN%^)
        set "SPID3R_FOUND=1"
    )
)
if not defined SPID3R_FOUND (
    if exist ".spid3r-data\toolchain\spid3r.exe" (
        echo  [OK] spid3r toolchain found in .spid3r-data\toolchain\
        set "SPID3R_FOUND=1"
    )
)
if not defined SPID3R_FOUND (
    where spid3r >nul 2>nul
    if not errorlevel 1 (
        echo  [OK] spid3r toolchain found on PATH
        set "SPID3R_FOUND=1"
    )
)
if not defined SPID3R_FOUND (
    echo  [!] spid3r toolchain not found ^(PATH, SPID3R_BIN, or .spid3r-data\toolchain^) - language
    echo      features, Run and Build need it. You can install or link it from inside the IDE.
)

set "LLAMA_FOUND="
if defined SPID3R_LLAMA_SERVER (
    if exist "%SPID3R_LLAMA_SERVER%" (
        echo  [OK] llama.cpp engine configured via SPID3R_LLAMA_SERVER
        set "LLAMA_FOUND=1"
    )
)
if not defined LLAMA_FOUND (
    if exist "vendor\llama\llama-server.exe" (
        echo  [OK] llama.cpp engine found in vendor\llama\
        set "LLAMA_FOUND=1"
    )
)
if not defined LLAMA_FOUND (
    if exist ".spid3r-data\runtime\llama\llama-server.exe" (
        echo  [OK] llama.cpp engine found in .spid3r-data\runtime\llama\
        set "LLAMA_FOUND=1"
    )
)
if not defined LLAMA_FOUND (
    if exist "scripts\ensure-llama.mjs" (
        echo  [..] llama.cpp inference engine missing - downloading pinned runtime...
        "%NODE_EXE%" scripts\ensure-llama.mjs
        if errorlevel 1 (
            echo  [!] Could not download llama.cpp engine right now ^(offline?^).
            echo      Local AI will retry automatically on first use, or run: npm run llama:ensure
        ) else (
            echo  [OK] llama.cpp engine ready
        )
    ) else (
        echo  [!] vendor\llama\llama-server.exe not found - local AI will auto-download it on first use.
    )
)

rem ---- 4. already running? just open the window --------------------
rem  A listener that answers HTTP 200 with an empty or unparsable body is a
rem  wedged bridge, not a healthy one. Treating it as healthy would silently
rem  keep an OLD build alive (one that may not know your current model
rem  selection) and the AI pane would report "the bridge is not running"
rem  while start.bat cheerfully says "already running". So require the real
rem  JSON contract: ok:true plus a pid.
rem
rem  Retried a few times: a bridge that was launched a moment ago may still be
rem  binding, and a single 3 s probe used to miss it — after which this script
rem  started a SECOND bridge. The bridge now refuses to be a duplicate and
rem  exits 0, but detecting the first one here avoids the pointless launch.
powershell -NoProfile -NonInteractive -Command "for ($i=0; $i -lt 4; $i++) { try { $r = Invoke-RestMethod -Uri '%APP_URL%/api/info' -TimeoutSec 2 -ErrorAction Stop; if ($r.ok -and $r.pid) { exit 0 } } catch {} ; Start-Sleep -Milliseconds 700 }; exit 1" >nul 2>nul
if not errorlevel 1 (
    echo  [OK] Bridge already running on %APP_URL% ^(pid answered^)
    if "%SPID3R_NO_BROWSER%"=="1" exit /b 0
    call :launch_ide 0
    echo  [..] Opening the IDE in full-screen app mode...
    timeout /t 2 /nobreak >nul
    exit /b 0
)
echo  [!] No healthy bridge is answering %APP_URL%.
echo      If another ANSNEW IDE window or a leftover node process is
echo      holding the port, close it first - otherwise the start below
echo      will fail with "port in use".
echo.

rem ---- 5. start the bridge -----------------------------------------
echo  [..] Starting bridge on %APP_URL% ...
echo.
if "%SPID3R_NO_BROWSER%"=="1" goto :run
call :launch_ide 1

rem ============================================================
rem  Supervisor loop.
rem
rem  The bridge used to be a single `node server\bridge.js` call: when it
rem  crashed, the tab stayed open and reconnected forever while nothing was
rem  listening, and the only cure was relaunching this file by hand. Now a
rem  non-zero exit is restarted automatically (three tries, 3 s apart), which is
rem  what "the bridge came back by itself" means to the user.
rem
rem  Exit codes that are NOT crashes:
rem    0            clean shutdown, or a healthy duplicate that stepped aside
rem    130 / 0xC000013A  the user pressed Ctrl+C in this window
rem ============================================================
set "RESTARTS=0"
:run
"%NODE_EXE%" server\bridge.js
set "EXIT_CODE=%errorlevel%"

if "%EXIT_CODE%"=="0" goto :done
if "%EXIT_CODE%"=="130" goto :done
if "%EXIT_CODE%"=="3221225786" goto :done
if "%EXIT_CODE%"=="-1073741510" goto :done

if %RESTARTS% GEQ 3 goto :failed
set /a RESTARTS+=1
echo.
echo  [!] Bridge exited with code %EXIT_CODE% - restarting in 3 s ^(attempt %RESTARTS% of 3^)...
timeout /t 3 /nobreak >nul
goto :run

:failed
echo.
echo  [X] Bridge stopped with code %EXIT_CODE% and could not be restarted.
echo      Common causes: port %PORT% in use, or a firewall prompt was cancelled.
echo.
echo      Process holding the port right now:
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%PORT%" ^| findstr LISTENING') do echo        pid %%p
echo.
echo      Close that process, then run this file again.
echo.
pause
exit /b %EXIT_CODE%

:launch_ide
set "WAIT_FOR_BRIDGE=%~1"
set "ANSNEW_OPEN_PS=$u='%APP_URL%'; $wait=%WAIT_FOR_BRIDGE%; if($wait -eq 1){$ok=$false; for($i=0;$i -lt 50;$i++){try{$r=Invoke-RestMethod -Uri ($u+'/api/info') -TimeoutSec 1 -ErrorAction Stop; if($r.ok -and $r.pid){$ok=$true; break}}catch{}; Start-Sleep -Milliseconds 300}; if(-not $ok){exit 0}}; Add-Type -AssemblyName System.Windows.Forms; $wa=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; $ww=[Math]::Max(1024,$wa.Width); $wh=[Math]::Max(700,$wa.Height); $lad=if($env:LOCALAPPDATA){$env:LOCALAPPDATA}else{[Environment]::GetFolderPath('LocalApplicationData')}; $prof=Join-Path $lad 'ANSNEWIDE\browser-profile'; New-Item -ItemType Directory -Force -Path $prof | Out-Null; $q=[char]34; $src='using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices; public static class AnsnewWin { public delegate bool EnumProc(IntPtr h, IntPtr l); [DllImport('+$q+'user32.dll'+$q+')] public static extern bool EnumWindows(EnumProc p, IntPtr l); [DllImport('+$q+'user32.dll'+$q+')] public static extern bool IsWindowVisible(IntPtr h); [DllImport('+$q+'user32.dll'+$q+')] public static extern bool IsZoomed(IntPtr h); [DllImport('+$q+'user32.dll'+$q+')] public static extern bool ShowWindow(IntPtr h, int n); [DllImport('+$q+'user32.dll'+$q+')] public static extern bool SetForegroundWindow(IntPtr h); [DllImport('+$q+'user32.dll'+$q+')] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport('+$q+'user32.dll'+$q+',CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int m); [DllImport('+$q+'user32.dll'+$q+',CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int m); public static List<IntPtr> Snap(){ var l=new List<IntPtr>(); EnumWindows((h,x)=>{ if(IsWindowVisible(h)) l.Add(h); return true; }, IntPtr.Zero); return l; } public static IntPtr Find(int pid, List<IntPtr> old, string tok){ IntPtr pri=IntPtr.Zero, tit=IntPtr.Zero; EnumWindows((h,x)=>{ if(!IsWindowVisible(h)) return true; var sb=new StringBuilder(256); GetWindowText(h,sb,256); string t=sb.ToString(); bool isNew=(old==null || !old.Contains(h)); if(isNew){ if(pid>0){ uint p=0; GetWindowThreadProcessId(h,out p); if(p==(uint)pid && t.Length>0){ pri=h; return false; } } var cs=new StringBuilder(128); GetClassName(h,cs,128); if(cs.ToString()=='+$q+'Chrome_WidgetWin_1'+$q+' && t.Length>0 && (t.IndexOf('+$q+'ANSNEW IDE'+$q+',StringComparison.OrdinalIgnoreCase)>=0 || (tok.Length>0 && t.IndexOf(tok,StringComparison.OrdinalIgnoreCase)>=0))){ pri=h; return false; } } if(tit==IntPtr.Zero && t.IndexOf('+$q+'ANSNEW IDE'+$q+',StringComparison.OrdinalIgnoreCase)>=0){ tit=h; } return true; }, IntPtr.Zero); return pri!=IntPtr.Zero ? pri : tit; } }'; if(-not ('AnsnewWin' -as [type])){ Add-Type -TypeDefinition $src }; $before=[AnsnewWin]::Snap(); $pf64=[Environment]::GetFolderPath('ProgramFiles'); $pf86=[Environment]::GetFolderPath('ProgramFilesX86'); $c=@((Join-Path $pf86 'Microsoft\Edge\Application\msedge.exe'),(Join-Path $pf64 'Microsoft\Edge\Application\msedge.exe'),(Join-Path $pf64 'Google\Chrome\Application\chrome.exe'),(Join-Path $pf86 'Google\Chrome\Application\chrome.exe'),(Join-Path $lad 'Google\Chrome\Application\chrome.exe'))|Where-Object{$_ -and (Test-Path $_)}|Select-Object -First 1; $p=$null; if($c){ $launchArgs=@(('--user-data-dir='+$q+$prof+$q),('--app='+$u),'--new-window','--start-maximized',('--window-position='+$wa.Left+','+$wa.Top),('--window-size='+$ww+','+$wh),'--no-first-run','--no-default-browser-check','--disable-background-mode'); $p=Start-Process -FilePath $c -ArgumentList $launchArgs -WindowStyle Maximized -PassThru }else{ $p=Start-Process -FilePath $u -WindowStyle Maximized -PassThru }; $lpid=if($p){$p.Id}else{0}; $tok=([Uri]$u).Authority; $sw=[System.Diagnostics.Stopwatch]::StartNew(); $z=0; while($sw.ElapsedMilliseconds -lt 7500){ $h=[AnsnewWin]::Find($lpid,$before,$tok); if($h -ne [IntPtr]::Zero){ if(-not [AnsnewWin]::IsZoomed($h)){ [AnsnewWin]::ShowWindow($h,3)|Out-Null; [AnsnewWin]::SetForegroundWindow($h)|Out-Null; $z=0 }else{ $z++; if($z -ge 4){break} } }; Start-Sleep -Milliseconds 120 }"
if "%WAIT_FOR_BRIDGE%"=="1" (
    start "" /b powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command Invoke-Expression $env:ANSNEW_OPEN_PS
) else (
    powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command Invoke-Expression $env:ANSNEW_OPEN_PS
)
set "ANSNEW_OPEN_PS="
exit /b 0

:done
exit /b 0
