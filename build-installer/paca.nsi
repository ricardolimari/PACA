Unicode true
; PACA - Protheus Administration & Control Agent
; Instalador NSIS (GUI, sem console, requer admin)

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

Name "PACA"
; Use a logo como ícone do instalador
!define MUI_ICON "paca.ico"
!define MUI_UNICON "paca.ico"
OutFile "..\INSTALADOR\PACA-Setup-0.4.67.exe"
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

  ${NSD_CreateLabel} 0 54u 100% 24u "O PACA será acessado em http://<IP-da-máquina>:$PortValue (rede) ou http://127.0.0.1:$PortValue (local)."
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
  SetRegView 64
  ; --- Detecta instalação existente (upgrade) ---
  ; Suporta migracao de PACAService.exe legado para NSSM
  IfFileExists "$INSTDIR\PACAService.exe" isUpgrade 0
  IfFileExists "$INSTDIR\nssm.exe" isUpgrade 0
  Goto freshInstall
  isUpgrade:
    MessageBox MB_OK|MB_ICONINFORMATION "O PACA já está instalado nesta máquina.$\n$\nEsta instalação será uma ATUALIZAÇÃO.$\nO instalador irá parar o serviço automaticamente antes de copiar os novos arquivos." IDOK upgradeDetected
    Abort
  upgradeDetected:
    DetailPrint "Atualização detectada: parando o serviço PACA..."
    nsExec::ExecToLog 'sc.exe stop PACA'
    Pop $0
    Sleep 3000
    ; Caso NSSM ainda exista, tenta parar por ele tambem
    nsExec::ExecToLog '"$INSTDIR\nssm.exe" stop PACA'
    Pop $0
    Sleep 1000
    ; Verifica se parou
    nsExec::ExecToLog 'sc.exe query PACA | findstr "STOPPED"'
    Pop $1
    StrCmp $1 0 0 serviceStopped
    Sleep 2000
  serviceStopped:
  freshInstall:
  ; --- App compilado ---
  ; Remover pastas antigas para garantir arquivos atualizados
  RMDir /r "$INSTDIR\app\dist"
  RMDir /r "$INSTDIR\app\scripts"
  RMDir /r "$INSTDIR\app\bin"

  ; Copiar pasta dist completa (inclui web/static com logo.png e tudo mais)
  SetOutPath "$INSTDIR\app\dist"
  File /r "content\app\dist\*.*"
  ; Forçar inclusão do favicon.ico via File /r explícito na subpasta
  SetOutPath "$INSTDIR\app\dist\web\static"
  File /r "content\app\dist\web\static\*.*"

  ; Copiar pasta scripts completa (pick.native.ps1 e futuros scripts)
  SetOutPath "$INSTDIR\app\scripts"
  File /r "content\app\scripts\*"

  SetOutPath "$INSTDIR\app\node_modules"
  File /r "content\app\node_modules\*"

  SetOutPath "$INSTDIR\app"
  File "content\app\package.json"

  ; --- advpls (TDS-CLI) embarcado ---
  SetOutPath "$INSTDIR\app\bin\advpls"
  File /r "content\app\bin\advpls\*"

  ; --- advpls 2.1 embarcado (modo language-server: Inspetor de Objetos) ---
  SetOutPath "$INSTDIR\app\bin\advpls21"
  File /r "content\app\bin\advpls21\*"

  ; --- Postgres clients embarcados 15/16/17 (psql/pg_dump/pg_restore + DLLs) ---
  SetOutPath "$INSTDIR\app\bin\pgsql\15"
  File /r "content\app\bin\pgsql\15\*.*"
  SetOutPath "$INSTDIR\app\bin\pgsql\16"
  File /r "content\app\bin\pgsql\16\*.*"
  SetOutPath "$INSTDIR\app\bin\pgsql\17"
  File /r "content\app\bin\pgsql\17\*.*"
  SetOutPath "$INSTDIR\app\bin\pgsql"
  File "content\app\bin\pgsql\README.txt"

  ; --- Runtime Node e NSSM ---
  SetOutPath "$INSTDIR\runtime"
  File "content\runtime\node.exe"

  SetOutPath "$INSTDIR"
  File "content\nssm.exe"

  ; --- Scripts de serviço (install/remove) ---
  SetOutPath "$INSTDIR\scripts"
  File "content\scripts\install-service.cmd"
  File "content\scripts\remove-service.cmd"

  ; --- Ícone do PACA para DisplayIcon ---
  SetOutPath "$INSTDIR"
  File "content\paca.ico"

  ; --- Pasta de logs ---
  CreateDirectory "$INSTDIR\logs"

  ; --- Remove PACAService.exe legado se existir (migracao para NSSM) ---
  Delete "$INSTDIR\PACAService.exe"
  Delete "$INSTDIR\PACAService.InstallLog"
  Delete "$INSTDIR\InstallUtil.InstallLog"

  ; --- Registra no Adicionar/Remover Programas ---
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "PACA - Protheus Administration & Control Agent"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "0.4.67"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "PACA"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\paca.ico,0"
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
  ; --- Corrige DisplayName (caso binário antigo tenha Assistant) ---
  nsExec::ExecToLog 'sc config PACA DisplayName= "PACA - Protheus Administration & Control Agent"'
  Pop $0

  ; --- Regra de firewall (fallback caso o script não rode) ---
  DetailPrint "Configurando regra de firewall para a porta $PortValue..."
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="PACA Web Panel" dir=in action=allow protocol=TCP localport=$PortValue'
  Pop $0

  ; --- Pergunta se deseja abrir o painel ---
  MessageBox MB_YESNO|MB_ICONQUESTION \
    "A instalação foi concluída com sucesso!$\n$\n\
    O serviço PACA está iniciando (pode levar alguns segundos).$\n$\n\
    Deseja abrir o painel web agora?" \
    IDYES OpenPanel IDNO Done

  OpenPanel:
    ExecShell "open" "http://127.0.0.1:$PortValue"
  Done:
SectionEnd

Section "Uninstall"
  SetRegView 64
  ; Para e remove o serviço primeiro — falhas aqui NUNCA abortam a desinstalação
  DetailPrint "Removendo serviço Windows 'PACA'..."
  nsExec::ExecToLog '"$INSTDIR\scripts\remove-service.cmd" "$INSTDIR"'
  Pop $0
  ; Fallback direto via sc.exe — garante remoção mesmo se nssm.exe/script
  ; já não existir, foi manipulado manualmente ou o serviço está em estado inesperado
  nsExec::ExecToLog 'sc.exe stop PACA'
  Pop $0
  nsExec::ExecToLog 'sc.exe delete PACA'
  Pop $0

  ; --- Remove regra de firewall (fallback) ---
  DetailPrint "Removendo regra de firewall..."
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="PACA Web Panel"'
  Pop $0

  ; --- Remove registros — SEMPRE executa, independente de falhas anteriores ---
  ; O instalador grava em 64-bit (SetRegView 64); sem SetRegView o desinstalador
  ; tentaria apagar em WOW6432Node e deixaria a chave real órfã em
  ; "Programas e Recursos" (sem ícone). Remove nas duas visões para robustez
  ; contra resíduos de instalações antigas e garante que a limpeza final ocorra
  ; mesmo se passos anteriores falharem ou o serviço já não existir.
  DetailPrint "Removendo registros de desinstalação..."
  SetRegView 64
  DeleteRegKey HKLM "${UNINST_KEY}"
  SetRegView 32
  DeleteRegKey HKLM "${UNINST_KEY}"
  SetRegView 64
  DeleteRegKey HKLM "Software\PACA"
  SetRegView 32
  DeleteRegKey HKLM "Software\PACA"
  SetRegView 64

  ; Remove arquivos
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\scripts"
  Delete "$INSTDIR\nssm.exe"
  Delete "$INSTDIR\PACAService.exe"
  Delete "$INSTDIR\PACAService.InstallLog"
  Delete "$INSTDIR\InstallUtil.InstallLog"
  Delete "$INSTDIR\paca.ico"
  Delete "$INSTDIR\uninstall.exe"
  Delete "$INSTDIR\logs\paca.out.log"
  Delete "$INSTDIR\logs\paca.err.log"
  RMDir "$INSTDIR\logs"
  RMDir /r "$INSTDIR"

  ; Observação: os dados (banco de auditoria) ficam em %PROGRAMDATA%\PACA
  ; e são preservados propositalmente durante a desinstalação.
  ReadEnvStr $1 "PROGRAMDATA"
  MessageBox MB_YESNO "O banco local de auditoria em $1\PACA foi preservado. Deseja apagá-lo também?" IDYES deldata IDNO nodata
  deldata:
    RMDir /r "$1\PACA"
  nodata:
SectionEnd
