; PACA - Protheus Administration & Control Assistant
; Instalador NSIS (GUI, sem console, requer admin)

Unicode true
!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

Name "PACA"
; Use a logo como ícone do instalador
!define MUI_ICON "paca.ico"
!define MUI_UNICON "paca.ico"
OutFile "out\PACA-Setup.exe"
InstallDir "$PROGRAMFILES64\PACA"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
ManifestDPIAware true

; Variáveis do formulário de porta
Var PortField
Var PortValue

; ---------- Configuração do MUI ----------
!define MUI_ABORTWARNING
!define MUI_DIRECTORYPAGE_TEXT_TOP "Escolha a pasta onde o PACA será instalado."
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "Pasta de instalação"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "license.txt"
!insertmacro MUI_PAGE_DIRECTORY
Page custom PortPage PortPageLeave
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "PortugueseBR"
!insertmacro MUI_LANGUAGE "English"

; ---------- Página de seleção de porta ----------
Function PortPage
  !insertmacro MUI_HEADER_TEXT "Porta de acesso" "Escolha a porta do painel web do PACA."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 20u 100% 12u "Porta do painel web (padrão: 1010):"
  Pop $0
  ${NSD_CreateText} 0 34u 120u 12u "1010"
  Pop $PortField

  ${NSD_CreateLabel} 0 54u 100% 24u "O PACA será acessado em http://127.0.0.1:<porta> após a instalação."
  Pop $0

  nsDialogs::Show
FunctionEnd

Function PortPageLeave
  ${NSD_GetText} $PortField $PortValue
  ; Valida que contém apenas dígitos e está entre 1 e 65535
  StrCpy $0 0
  StrLen $1 $PortValue
  ${If} $1 == 0
    Goto invalid
  ${EndIf}
  loop:
    ${If} $0 >= $1
      Goto checkRange
    ${EndIf}
    StrCpy $2 $PortValue 1 $0
    Push $2
    Call isDigit
    Pop $2
    ${If} $2 != 1
      Goto invalid
    ${EndIf}
    IntOp $0 $0 + 1
    Goto loop
  checkRange:
    ; Se for menor que 1 -> inválido. Se for maior, continua para o teto.
    IntCmpU $PortValue 1 valid invalid cont
  cont:
    ; Se for maior que 65535 -> inválido.
    IntCmpU $PortValue 65535 valid valid invalid
  invalid:
    MessageBox MB_OK|MB_ICONSTOP "Porta inválida. Informe um número entre 1 e 65535."
    Abort
  valid:
FunctionEnd

Function isDigit
  Exch $R0
  StrCmp $R0 "0" digit
  StrCmp $R0 "1" digit
  StrCmp $R0 "2" digit
  StrCmp $R0 "3" digit
  StrCmp $R0 "4" digit
  StrCmp $R0 "5" digit
  StrCmp $R0 "6" digit
  StrCmp $R0 "7" digit
  StrCmp $R0 "8" digit
  StrCmp $R0 "9" digit
  StrCpy $R0 0
  Goto done
  digit:
  StrCpy $R0 1
  done:
  Exch $R0
FunctionEnd

!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PACA"

Section "Instalar PACA" SEC_MAIN
  ; --- Upgrade sobre instalação existente: para o serviço antes de sobrescrever,
  ; --- evitando arquivos bloqueados (não é preciso desinstalar primeiro) ---
  IfFileExists "$INSTDIR\nssm.exe" upgradeStop 0
  Goto upgradeCopy
  upgradeStop:
    DetailPrint "Atualizando instalação existente: parando o serviço PACA..."
    nsExec::ExecToLog '"$INSTDIR\nssm.exe" stop PACA'
    Pop $0
    Sleep 2000
  upgradeCopy:
  RMDir /r "$INSTDIR\app\dist"
  RMDir /r "$INSTDIR\app\scripts"

  ; --- App compilado ---
  SetOutPath "$INSTDIR\app\dist"
  File /r "content\app\dist\*"

  SetOutPath "$INSTDIR\app\node_modules"
  File /r "content\app\node_modules\*"

  SetOutPath "$INSTDIR\app"
  File "content\app\package.json"

  SetOutPath "$INSTDIR\app\scripts"
  File "content\scripts\pick.native.ps1"

  ; --- advpls (TDS-CLI) embarcado ---
  SetOutPath "$INSTDIR\app\bin\advpls"
  File "content\app\bin\advpls\advpls.exe"

  ; --- Runtime Node e NSSM ---
  SetOutPath "$INSTDIR\runtime"
  File "content\runtime\node.exe"

  SetOutPath "$INSTDIR"
  File "content\nssm.exe"

  ; --- Scripts de serviço ---
  SetOutPath "$INSTDIR\scripts"
  File "content\scripts\install-service.cmd"
  File "content\scripts\remove-service.cmd"

  ; --- Pasta de logs ---
  CreateDirectory "$INSTDIR\logs"

  ; --- Registra no Adicionar/Remover Programas ---
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "PACA - Protheus Administration & Control Assistant"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "0.3.4"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "PACA"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\runtime\node.exe"
  WriteRegStr HKLM "${UNINST_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1

  ; --- Cria o uninstaller ---
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; --- Instala e inicia o serviço ---
  DetailPrint "Instalando serviço Windows 'PACA' na porta $PortValue..."
  nsExec::ExecToLog '"$INSTDIR\scripts\install-service.cmd" "$INSTDIR" "$PortValue"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "ATENÇÃO: falha ao instalar o serviço. Veja o log em $INSTDIR\logs."
  ${EndIf}

  ; --- Abre o navegador após instalar ---
  ExecShell "open" "http://127.0.0.1:$PortValue"
SectionEnd

Section "Uninstall"
  ; Para e remove o serviço primeiro
  DetailPrint "Removendo serviço Windows 'PACA'..."
  nsExec::ExecToLog '"$INSTDIR\scripts\remove-service.cmd" "$INSTDIR"'

  ; Remove registros
  DeleteRegKey HKLM "${UNINST_KEY}"
  DeleteRegKey HKLM "Software\PACA"

  ; Remove arquivos
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\scripts"
  Delete "$INSTDIR\nssm.exe"
  Delete "$INSTDIR\uninstall.exe"
  Delete "$INSTDIR\logs\paca.out.log"
  Delete "$INSTDIR\logs\paca.err.log"
  RMDir "$INSTDIR\logs"
  RMDir "$INSTDIR"

  ; Observação: os dados (banco de auditoria) ficam em %PROGRAMDATA%\PACA
  ; e são preservados propositalmente durante a desinstalação.
  ReadEnvStr $1 "PROGRAMDATA"
  MessageBox MB_YESNO "O banco local de auditoria em $1\PACA foi preservado. Deseja apagá-lo também?" IDYES deldata IDNO nodata
  deldata:
    RMDir /r "$1\PACA"
  nodata:
SectionEnd
