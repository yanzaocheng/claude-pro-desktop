; Keep a second shortcut click from loading dependencies while NSIS is replacing them.
; The installer starts the updated process itself, after customInstall.
!macro customInit
  ${if} ${isUpdated}
    Push $0
    Push $1
    Push $2
    ReadEnvStr $0 "LOCALAPPDATA"
    ${if} $0 != ""
      CreateDirectory "$0\claude-pro-desktop-updater"
      System::Call 'kernel32::GetCurrentProcessId() i .r1'
      FileOpen $2 "$0\claude-pro-desktop-updater\installing.pid" w
      ${ifNot} ${Errors}
        FileWrite $2 "$1"
        FileClose $2
      ${endif}
      ClearErrors
    ${endif}
    Pop $2
    Pop $1
    Pop $0
  ${endif}
!macroend

!macro customInstall
  ${if} ${isUpdated}
    Push $0
    ReadEnvStr $0 "LOCALAPPDATA"
    ${if} $0 != ""
      Delete "$0\claude-pro-desktop-updater\installing.pid"
      ClearErrors
    ${endif}
    Pop $0
  ${endif}
!macroend

; An update is started by the running app, which quits right after. electron-builder's stock check runs three
; 32-bit PowerShell processes with fixed sleeps (about 5 s, then the same in the old version's uninstaller, and more
; when a helper process is left). One 64-bit PowerShell does it in about 0.4 s: a 32-bit one cannot read 64-bit
; processes' paths, and Sysnative is the 64-bit System32 as this 32-bit installer sees it. It waits up to 2 s for
; the app's processes in $INSTDIR to end, then stops what is left. The folder goes in through the environment, so
; no character of it can break the command. Anything else (a manual install or uninstall, no PowerShell, a process
; that would not end) takes the stock check, prompts included. (With customCheckAppRunning defined, the stock code
; no longer declares what its check needs.)
!include "getProcessInfo.nsh"
Var pid
Var cpdCheck

!macro customCheckAppRunning
  StrCpy $cpdCheck "stock"
  ${if} ${isUpdated}
    StrCpy $R0 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    ${if} ${FileExists} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
      StrCpy $R0 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    ${endif}
    System::Call 'kernel32::SetEnvironmentVariable(t "CPD_INSTDIR", t "$INSTDIR\")'
    nsExec::Exec `"$R0" -NoLogo -NoProfile -NonInteractive -Command "$$d=$$env:CPD_INSTDIR; if (-not $$d) { exit 4 }; $$n=[IO.Path]::GetFileNameWithoutExtension('${APP_EXECUTABLE_FILENAME}'); function Left { @(Get-Process -Name $$n,'OpenConsole','elevate' -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$d, 'OrdinalIgnoreCase') }) }; $$t=[DateTime]::UtcNow.AddSeconds(2); while (($$p=Left).Count -and [DateTime]::UtcNow -lt $$t) { Start-Sleep -Milliseconds 100 }; if ($$p.Count) { $$p | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 300; if ((Left).Count) { exit 3 } }; exit 0"`
    Pop $R1
    ${if} $R1 == 0
      StrCpy $cpdCheck "done"
    ${endif}
  ${endif}
  ${if} $cpdCheck != "done"
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  ${endif}
!macroend
