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
