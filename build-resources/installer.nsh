; Windows Explorer's preview pane for PDF files.
;
; CIT-PDF cannot draw there itself: the pane takes a COM library, not an
; Electron app. Windows already falls back to whatever handler .pdf has, so
; only a PC left without a working one is given Microsoft Edge's. It goes on
; CIT-PDF's own file class, so it applies only while CIT-PDF opens PDF files,
; and uninstalling removes it with the class.

!include "LogicLib.nsh"
!include "x64.nsh"

!define CIT_PREVIEW_KEY "shellex\{8895b1c6-b41f-4c1c-a562-0d564250836f}"
!define CIT_EDGE_PREVIEW "{3A84F9C2-6164-485C-A7D9-4B27F8AC009E}"

!macro citPreviewPane EXT FILECLASS
  Push $0
  Push $1
  ; Handlers are registered in the 64-bit view, also for the 32-bit app.
  ${If} ${RunningX64}
    SetRegView 64
  ${EndIf}

  ; Decided afresh on every install, in case the PC has gained a handler.
  DeleteRegKey SHELL_CONTEXT "Software\Classes\${FILECLASS}\${CIT_PREVIEW_KEY}"

  StrCpy $1 ""
  ReadRegStr $0 HKCR ".${EXT}\${CIT_PREVIEW_KEY}" ""
  ${If} $0 != ""
    ; A handler whose program is gone does not count.
    ReadRegStr $1 HKCR "CLSID\$0\InprocServer32" ""
    ${If} $1 == ""
      ReadRegStr $1 HKCR "CLSID\$0\LocalServer32" ""
    ${EndIf}
  ${EndIf}

  ${If} $1 == ""
    ReadRegStr $0 HKCR "CLSID\${CIT_EDGE_PREVIEW}\InprocServer32" ""
    ${If} $0 != ""
    ${AndIf} ${FileExists} "$0"
      WriteRegStr SHELL_CONTEXT "Software\Classes\${FILECLASS}\${CIT_PREVIEW_KEY}" "" "${CIT_EDGE_PREVIEW}"
    ${EndIf}
  ${EndIf}

  ${If} ${RunningX64}
    SetRegView lastused
  ${EndIf}
  !insertmacro UPDATEFILEASSOC
  Pop $1
  Pop $0
!macroend

!macro customInstall
  ; The name in "fileAssociations" of electron-builder.json.
  !insertmacro citPreviewPane "pdf" "PDF Document"
!macroend
