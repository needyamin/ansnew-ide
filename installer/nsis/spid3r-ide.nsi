Unicode True
SetCompressor /SOLID lzma
RequestExecutionLevel user

!ifndef APP_VERSION
  !define APP_VERSION "0.1.0"
!endif
!ifndef APP_VERSION_4
  !define APP_VERSION_4 "0.1.0.0"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must be defined"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be defined"
!endif
!ifndef ASSETS_DIR
  !error "ASSETS_DIR must be defined"
!endif

!define PRODUCT_NAME "ANSNEW IDE"
!define PRODUCT_PUBLISHER "ANSNEW TECH."
!define PRODUCT_WEB_SITE "https://github.com/needyamin/ansnew-ide"
!define UNINST_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ANSNEWIDE"

Name "${PRODUCT_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\ANSNEW IDE"
InstallDirRegKey HKCU "${UNINST_REG_KEY}" "InstallLocation"
ShowInstDetails show
ShowUnInstDetails show

VIProductVersion "${APP_VERSION_4}"
VIAddVersionKey "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey "CompanyName" "${PRODUCT_PUBLISHER}"
VIAddVersionKey "FileDescription" "${PRODUCT_NAME} Installer"
VIAddVersionKey "FileVersion" "${APP_VERSION_4}"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright (C) ANSNEW TECH."

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

!define MUI_ABORTWARNING
!define MUI_ICON "${ASSETS_DIR}\spid3r-ide.ico"
!define MUI_UNICON "${ASSETS_DIR}\spid3r-ide.ico"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "${ASSETS_DIR}\nsis-header.bmp"
!define MUI_HEADERIMAGE_UNBITMAP "${ASSETS_DIR}\nsis-header.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${ASSETS_DIR}\nsis-welcome.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${ASSETS_DIR}\nsis-welcome.bmp"
!define MUI_FINISHPAGE_RUN "$INSTDIR\ANSNEWIDE.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Launch ${PRODUCT_NAME}"
!define MUI_UNCONFIRMPAGE_TEXT_TOP "This will completely remove ${PRODUCT_NAME}, its background services, and all local IDE data (including local models, SDKs, caches, and shortcuts) from your computer."

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "English"

; Terminates ANSNEWIDE.exe plus any child bridge/llama/toolchain/browser-profile processes
; locking $R0 (install directory) or $R1\ANSNEWIDE / $R1\Spid3rIDE (data base directory).
!macro StopAnsnewProcessesBody
  nsExec::ExecToLog 'taskkill /IM ANSNEWIDE.exe /T /F'
  Pop $0

  StrCpy $2 "$R0"
  ${If} $2 != ""
    System::Call 'kernel32::GetLongPathNameW(t r2, t .r4, i ${NSIS_MAX_STRLEN}) i .r5'
    ${If} $5 > 0
      ${If} $4 != ""
        StrCpy $2 "$4"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  StrCpy $3 "$R1"
  ${If} $3 != ""
    System::Call 'kernel32::GetLongPathNameW(t r3, t .r4, i ${NSIS_MAX_STRLEN}) i .r5'
    ${If} $5 > 0
      ${If} $4 != ""
        StrCpy $3 "$4"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  System::Call 'Kernel32::SetEnvironmentVariableW(t "ANSNEW_STOP_INST", t "$2")'
  System::Call 'Kernel32::SetEnvironmentVariableW(t "ANSNEW_STOP_INST_RAW", t "$R0")'
  System::Call 'Kernel32::SetEnvironmentVariableW(t "ANSNEW_STOP_DATA", t "$3")'
  System::Call 'Kernel32::SetEnvironmentVariableW(t "ANSNEW_STOP_DATA_RAW", t "$R1")'

  InitPluginsDir
  ClearErrors
  FileOpen $6 "$PLUGINSDIR\stop-ansnew.ps1" w
  ${IfNot} ${Errors}
    FileWrite $6 `$$instRoots = @($$env:ANSNEW_STOP_INST, $$env:ANSNEW_STOP_INST_RAW) | Where-Object { $$_ } | Select-Object -Unique$\r$\n`
    FileWrite $6 `$$dataBases = @($$env:ANSNEW_STOP_DATA, $$env:ANSNEW_STOP_DATA_RAW) | Where-Object { $$_ } | Select-Object -Unique$\r$\n`
    FileWrite $6 `$$dataDirs = @(); $$profDirs = @()$\r$\n`
    FileWrite $6 `foreach ($$db in $$dataBases) { $$d1 = Join-Path $$db 'ANSNEWIDE'; $$dataDirs += $$d1; $$dataDirs += (Join-Path $$db 'Spid3rIDE'); $$profDirs += (Join-Path $$d1 'browser-profile') }$\r$\n`
    FileWrite $6 `$$procs = try { Get-CimInstance Win32_Process -ErrorAction Stop } catch { Get-WmiObject Win32_Process -ErrorAction SilentlyContinue }$\r$\n`
    FileWrite $6 `foreach ($$p in $$procs) {$\r$\n`
    FileWrite $6 `  if (-not $$p) { continue }$\r$\n`
    FileWrite $6 `  $$ep = [string]$$p.ExecutablePath; $$cl = [string]$$p.CommandLine; $$kill = $$false$\r$\n`
    FileWrite $6 `  foreach ($$ir in $$instRoots) { if ($$ep.StartsWith($$ir + '\', [StringComparison]::OrdinalIgnoreCase)) { $$kill = $$true } }$\r$\n`
    FileWrite $6 `  if (-not $$kill -and ($$p.Name -match '^(node|llama-server|spid3r)\.exe$$')) {$\r$\n`
    FileWrite $6 `    foreach ($$dd in $$dataDirs) { if ($$ep.StartsWith($$dd, [StringComparison]::OrdinalIgnoreCase) -or $$cl.IndexOf($$dd, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $$kill = $$true } }$\r$\n`
    FileWrite $6 `  }$\r$\n`
    FileWrite $6 `  if (-not $$kill -and ($$p.Name -match '^(msedge|chrome)\.exe$$')) {$\r$\n`
    FileWrite $6 `    foreach ($$pd in $$profDirs) { if ($$cl.IndexOf($$pd, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $$kill = $$true } }$\r$\n`
    FileWrite $6 `    if ($$cl.IndexOf('ANSNEWIDE\browser-profile', [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $$cl.IndexOf('ANSNEWIDE/browser-profile', [StringComparison]::OrdinalIgnoreCase) -ge 0) { $$kill = $$true }$\r$\n`
    FileWrite $6 `  }$\r$\n`
    FileWrite $6 `  if ($$kill) { try { Stop-Process -Id $$p.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }$\r$\n`
    FileWrite $6 `}$\r$\n`
    FileClose $6
    nsExec::ExecToLog 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\stop-ansnew.ps1"'
    Pop $0
    Delete "$PLUGINSDIR\stop-ansnew.ps1"
  ${EndIf}

  System::Call 'Kernel32::SetEnvironmentVariableW(t "ANSNEW_STOP_INST", n)'
  System::Call 'Kernel32::SetEnvironmentVariableW(t "ANSNEW_STOP_INST_RAW", n)'
  System::Call 'Kernel32::SetEnvironmentVariableW(t "ANSNEW_STOP_DATA", n)'
  System::Call 'Kernel32::SetEnvironmentVariableW(t "ANSNEW_STOP_DATA_RAW", n)'
  Sleep 600
!macroend

Function StopAnsnewProcesses
  !insertmacro StopAnsnewProcessesBody
FunctionEnd

Function un.StopAnsnewProcesses
  !insertmacro StopAnsnewProcessesBody
FunctionEnd

Function .onInit
  StrCpy $R0 "$INSTDIR"
  StrCpy $R1 "$LOCALAPPDATA"
  Call StopAnsnewProcesses
FunctionEnd

Section "ANSNEW IDE" SecMain
  SectionIn RO
  SetOutPath "$INSTDIR"

  File /r "${STAGE_DIR}\*.*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ReadEnvStr $0 "ANSNEW_UNINSTALL_SKIP_SHELL"
  ${If} $0 != "1"
    ; Shortcuts with explicit IDE logo resource
    CreateDirectory "$SMPROGRAMS\${PRODUCT_NAME}"
    CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}\${PRODUCT_NAME}.lnk" "$INSTDIR\ANSNEWIDE.exe" "" "$INSTDIR\ANSNEWIDE.exe" 0
    CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}\Uninstall ${PRODUCT_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\spid3r-ide.ico" 0
    CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\ANSNEWIDE.exe" "" "$INSTDIR\ANSNEWIDE.exe" 0

    ; Add/Remove Programs registration (per-user HKCU)
    ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
    IntFmt $0 "0x%08X" $0

    WriteRegStr HKCU "${UNINST_REG_KEY}" "DisplayName" "${PRODUCT_NAME}"
    WriteRegStr HKCU "${UNINST_REG_KEY}" "DisplayVersion" "${APP_VERSION}"
    WriteRegStr HKCU "${UNINST_REG_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
    WriteRegStr HKCU "${UNINST_REG_KEY}" "URLInfoAbout" "${PRODUCT_WEB_SITE}"
    WriteRegStr HKCU "${UNINST_REG_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UNINST_REG_KEY}" "DisplayIcon" "$INSTDIR\ANSNEWIDE.exe,0"
    WriteRegStr HKCU "${UNINST_REG_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegStr HKCU "${UNINST_REG_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
    WriteRegDWORD HKCU "${UNINST_REG_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNINST_REG_KEY}" "NoRepair" 1
    WriteRegDWORD HKCU "${UNINST_REG_KEY}" "EstimatedSize" $0
  ${EndIf}
SectionEnd

Section "Uninstall"
  ReadEnvStr $R1 "ANSNEW_UNINSTALL_LOCALAPPDATA"
  ${If} $R1 == ""
    StrCpy $R1 "$LOCALAPPDATA"
  ${EndIf}
  StrCpy $R0 "$INSTDIR"

  SetOutPath "$TEMP"
  Call un.StopAnsnewProcesses

  ${If} ${FileExists} "$INSTDIR\node\node.exe"
    ${If} ${FileExists} "$INSTDIR\server\uninstall-cleanup.js"
      nsExec::ExecToLog '"$INSTDIR\node\node.exe" "$INSTDIR\server\uninstall-cleanup.js" --app-root "$INSTDIR" --data-root "$R1\ANSNEWIDE"'
      Pop $0
    ${EndIf}
  ${EndIf}

  ReadEnvStr $0 "ANSNEW_UNINSTALL_SKIP_SHELL"
  ${If} $0 != "1"
    Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
    Delete "$DESKTOP\Spid3r IDE.lnk"
    RMDir /r "$SMPROGRAMS\${PRODUCT_NAME}"
    RMDir /r "$SMPROGRAMS\Spid3r IDE"
  ${EndIf}

  ; Retry directory cleanup to allow freshly killed child processes to release locks.
  StrLen $1 "$INSTDIR"
  StrLen $2 "$R1"
  ${For} $R2 1 5
    ${If} $1 > 3
      ${If} ${FileExists} "$INSTDIR\*.*"
        RMDir /r "$INSTDIR"
      ${EndIf}
    ${EndIf}
    ${If} $2 > 3
      ${If} ${FileExists} "$R1\ANSNEWIDE\*.*"
        RMDir /r "$R1\ANSNEWIDE"
      ${EndIf}
      ${If} ${FileExists} "$R1\Spid3rIDE\*.*"
        RMDir /r "$R1\Spid3rIDE"
      ${EndIf}
    ${EndIf}
    ${If} ${FileExists} "$TEMP\spid3r-uploads\*.*"
      RMDir /r "$TEMP\spid3r-uploads"
    ${EndIf}

    ${IfNot} ${FileExists} "$INSTDIR\*.*"
    ${AndIfNot} ${FileExists} "$R1\ANSNEWIDE\*.*"
    ${AndIfNot} ${FileExists} "$R1\Spid3rIDE\*.*"
      ${ExitFor}
    ${EndIf}
    Sleep 500
  ${Next}

  ${If} $1 > 3
    ${If} ${FileExists} "$INSTDIR\*.*"
      RMDir /r /REBOOTOK "$INSTDIR"
    ${EndIf}
  ${EndIf}
  ${If} $2 > 3
    ${If} ${FileExists} "$R1\ANSNEWIDE\*.*"
      RMDir /r /REBOOTOK "$R1\ANSNEWIDE"
    ${EndIf}
  ${EndIf}

  ${If} $0 != "1"
    DeleteRegKey HKCU "${UNINST_REG_KEY}"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Spid3rIDE"
  ${EndIf}
SectionEnd
