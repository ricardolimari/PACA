Unicode true
; PACA - Protheus Administration & Control Agent
; Instalador NSIS (GUI, sem console, requer admin)

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "StrFunc.nsh"
${StrStr}

Name "PACA"
; Use a logo como ícone do instalador
!define MUI_ICON "paca.ico"
!define MUI_UNICON "paca.ico"
OutFile "..\INSTALADOR\PACA-Setup-1.4.70.exe"
InstallDir "$PROGRAMFILES64\PACA"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
ManifestDPIAware true

; Variáveis do formulário de porta
Var PortField
Var PortValue
; Atualização: 1 quando já existe uma instalação (em qualquer disco)
Var IsUpgrade
Var WelcomeText
Var FinishText

!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PACA"
!define PACA_KEY "Software\PACA"
!define SVC_PARAMS_KEY "SYSTEM\CurrentControlSet\Services\PACA\Parameters"

; ---------- Configuração do MUI ----------
!define MUI_ABORTWARNING
!define MUI_DIRECTORYPAGE_TEXT_TOP "Escolha a pasta onde o PACA será instalado."
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "Pasta de instalação"
!define MUI_WELCOMEPAGE_TEXT "$WelcomeText"

; Tela final: a opção de abrir o painel fica junto do botão Concluir.
!define MUI_FINISHPAGE_TEXT "$FinishText"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Abrir o painel do PACA no navegador"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenPanel

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "license.txt"
!define MUI_PAGE_CUSTOMFUNCTION_PRE DirectoryPagePre
!insertmacro MUI_PAGE_DIRECTORY
Page custom PortPage PortPageLeave
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "PortugueseBR"
!insertmacro MUI_LANGUAGE "English"

; ---------- Detecção de instalação existente ----------
; O cliente pode ter instalado em qualquer disco/pasta (ex.: P:\PACA). Antes só
; a pasta padrão (Program Files) era conferida, e uma atualização virava uma
; instalação nova em paralelo. A pasta real é procurada, nesta ordem, em:
;   1. HKLM\Software\PACA "InstallDir" (gravado a partir da 0.4.69)
;   2. parâmetro AppDirectory do serviço NSSM (<pasta>\app)
;   3. UninstallString de "Programas e Recursos" (<pasta>\uninstall.exe)
; e só vale se a pasta tiver nssm.exe (ou o PACAService.exe legado).

; Retorna 1 em $R9 se $R8 é uma pasta de instalação do PACA.
Function IsPacaDir
  StrCpy $R9 0
  StrCmp $R8 "" done
  IfFileExists "$R8\nssm.exe" 0 +3
    StrCpy $R9 1
    Goto done
  IfFileExists "$R8\PACAService.exe" 0 done
    StrCpy $R9 1
  done:
FunctionEnd

; Tira um sufixo ($R7) do fim de $R8, se estiver lá (sem diferenciar maiúsculas).
Function TrimSuffix
  StrLen $0 $R7
  StrLen $1 $R8
  IntCmp $1 $0 0 done 0
  IntOp $2 $1 - $0
  StrCpy $3 $R8 "" $2
  StrCmp $3 $R7 0 done
  StrCpy $R8 $R8 $2
  done:
FunctionEnd

Function DetectExistingInstall
  StrCpy $IsUpgrade 0
  SetRegView 64

  ; 1. Chave própria do PACA
  ReadRegStr $R8 HKLM "${PACA_KEY}" "InstallDir"
  Call IsPacaDir
  StrCmp $R9 1 found

  ; 2. Serviço NSSM: AppDirectory = <pasta>\app
  ReadRegStr $R8 HKLM "${SVC_PARAMS_KEY}" "AppDirectory"
  StrCpy $R7 "\app"
  Call TrimSuffix
  Call IsPacaDir
  StrCmp $R9 1 found

  ; 3. Programas e Recursos (64 e 32 bits): "<pasta>\uninstall.exe"
  ReadRegStr $R8 HKLM "${UNINST_KEY}" "UninstallString"
  StrCmp $R8 "" 0 +3
    SetRegView 32
    ReadRegStr $R8 HKLM "${UNINST_KEY}" "UninstallString"
  SetRegView 64
  StrCpy $0 $R8 1
  StrCmp $0 '"' 0 +2
    StrCpy $R8 $R8 "" 1
  StrCpy $R7 '"'
  Call TrimSuffix
  StrCpy $R7 "\uninstall.exe"
  Call TrimSuffix
  Call IsPacaDir
  StrCmp $R9 1 found

  ; 4. Pasta padrão
  StrCpy $R8 $INSTDIR
  Call IsPacaDir
  StrCmp $R9 1 found
  Return

  found:
    StrCpy $INSTDIR $R8
    StrCpy $IsUpgrade 1
FunctionEnd

; Lê a porta da instalação existente para não trocá-la sem querer na atualização.
Function DetectExistingPort
  StrCpy $PortValue "1010"
  SetRegView 64
  ReadRegStr $0 HKLM "${PACA_KEY}" "Port"
  StrCmp $0 "" fromService 0
    StrCpy $PortValue $0
    Return
  fromService:
  ; AppEnvironmentExtra é REG_MULTI_SZ: lido via reg.exe ("...\0PACA_PORT=1010\0...")
  nsExec::ExecToStack 'reg.exe query "HKLM\${SVC_PARAMS_KEY}" /v AppEnvironmentExtra'
  Pop $0
  Pop $1
  StrCmp $0 0 0 done
  ${StrStr} $2 $1 "PACA_PORT="
  StrCmp $2 "" done
  StrCpy $2 $2 "" 10
  StrCpy $3 ""
  StrCpy $4 0
  digits:
    StrCpy $5 $2 1 $4
    StrCmp $5 "" endDigits
    Push $5
    Call isDigit
    Pop $6
    StrCmp $6 1 0 endDigits
    StrCpy $3 "$3$5"
    IntOp $4 $4 + 1
    IntCmp $4 5 endDigits digits endDigits
  endDigits:
  StrCmp $3 "" done
  StrCpy $PortValue $3
  done:
FunctionEnd

Function .onInit
  Call DetectExistingInstall
  ${If} $IsUpgrade == 1
    Call DetectExistingPort
    StrCpy $WelcomeText "O PACA já está instalado nesta máquina em:$\r$\n$INSTDIR$\r$\n$\r$\nEsta instalação será uma ATUALIZAÇÃO na mesma pasta. O serviço PACA será parado antes da cópia dos arquivos e religado no final. Configurações, usuários e auditoria são mantidos.$\r$\n$\r$\nClique em Avançar para continuar."
  ${Else}
    StrCpy $PortValue "1010"
    StrCpy $WelcomeText "Este assistente vai instalar o PACA - Protheus Administration & Control Agent nesta máquina, como serviço do Windows.$\r$\n$\r$\nClique em Avançar para continuar."
  ${EndIf}
FunctionEnd

; Na atualização a pasta é a da instalação existente: não pergunta de novo.
Function DirectoryPagePre
  ${If} $IsUpgrade == 1
    Abort
  ${EndIf}
FunctionEnd

; Botão Concluir com "Abrir o painel" marcado: o instalador fecha na hora e um
; PowerShell oculto espera a porta responder (até ~45 s, o serviço ainda está
; subindo) e então abre o navegador — sem tela de "conexão recusada".
Function OpenPanel
  ExecShell "open" "powershell.exe" `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "for($$i=0;$$i -lt 90;$$i++){try{$$c=New-Object Net.Sockets.TcpClient('127.0.0.1',$PortValue);$$c.Close();break}catch{Start-Sleep -Milliseconds 500}};Start-Process 'http://127.0.0.1:$PortValue'"` SW_HIDE
FunctionEnd

; ---------- Página de seleção de porta ----------
Function PortPage
  ${If} $IsUpgrade == 1
    !insertmacro MUI_HEADER_TEXT "Porta de acesso" "Porta atual do painel web do PACA (mantenha para não mudar o endereço)."
  ${Else}
    !insertmacro MUI_HEADER_TEXT "Porta de acesso" "Escolha a porta do painel web do PACA."
  ${EndIf}
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 20u 100% 12u "Porta do painel web (padrão: 1010):"
  Pop $0
  ${NSD_CreateText} 0 34u 120u 12u "$PortValue"
  Pop $PortField

  ${NSD_CreateLabel} 0 54u 100% 24u "O PACA será acessado em http://<IP-da-máquina>:<porta> (rede) ou http://127.0.0.1:<porta> (local)."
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

Section "Instalar PACA" SEC_MAIN
  SetRegView 64
  ; --- Detecta instalação existente (upgrade) ---
  ; $INSTDIR já aponta para a instalação existente (DetectExistingInstall, em
  ; qualquer disco). Suporta migracao de PACAService.exe legado para NSSM.
  IfFileExists "$INSTDIR\PACAService.exe" isUpgrade 0
  IfFileExists "$INSTDIR\nssm.exe" isUpgrade 0
  Goto freshInstall
  isUpgrade:
    DetailPrint "Atualização detectada em $INSTDIR: parando o serviço PACA..."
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
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "1.4.70"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "PACA"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\paca.ico,0"
  WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  ; Pasta e porta para a próxima atualização achar esta instalação (qualquer disco)
  WriteRegStr HKLM "${PACA_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "${PACA_KEY}" "Port" "$PortValue"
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

  ; A opção de abrir o painel fica na tela final, junto do botão Concluir.
  ${If} $IsUpgrade == 1
    StrCpy $FinishText "O PACA foi atualizado em $INSTDIR.$\r$\n$\r$\nO serviço PACA está iniciando (pode levar alguns segundos). Painel: http://127.0.0.1:$PortValue$\r$\n$\r$\nClique em Concluir para fechar o instalador."
  ${Else}
    StrCpy $FinishText "O PACA foi instalado em $INSTDIR.$\r$\n$\r$\nO serviço PACA está iniciando (pode levar alguns segundos). Painel: http://127.0.0.1:$PortValue$\r$\n$\r$\nClique em Concluir para fechar o instalador."
  ${EndIf}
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
