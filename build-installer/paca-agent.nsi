Unicode true
; PACA Agente - Protheus Administration & Control Agent
; Instalador NSIS do AGENTE (GUI, sem console, requer admin).
; O agente é o mesmo programa do PACA rodando em modo agente (PACA_MODE=agent): sem painel nem login,
; só atende o PACA principal com um token. Instalação independente do PACA principal (pasta, serviço,
; dados e regra de firewall próprios): os dois podem coexistir na mesma máquina.
; Encoding: UTF-8 COM BOM + "Unicode true" na primeira linha (ver AGENTS.md).

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

Name "PACA Agente"
!define MUI_ICON "paca.ico"
!define MUI_UNICON "paca.ico"
OutFile "..\INSTALADOR\PACA-Agent-Setup-1.4.72.exe"
InstallDir "$PROGRAMFILES64\PACA-Agent"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
ManifestDPIAware true

; Campos do formulário
Var PortField
Var PortValue
Var IpField
Var IpValue
Var TokenText
; Atualização: 1 quando já existe um PACA Agente instalado (em qualquer disco)
Var IsUpgrade
Var WelcomeText

!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PACA-Agent"
!define AGENT_KEY "Software\PACA-Agent"
!define SVC_PARAMS_KEY "SYSTEM\CurrentControlSet\Services\PACA-Agent\Parameters"
!define SVC_NAME "PACA-Agent"
!define FW_RULE "PACA Agent"

; ---------- Configuração do MUI ----------
!define MUI_ABORTWARNING
!define MUI_DIRECTORYPAGE_TEXT_TOP "Escolha a pasta onde o PACA Agente será instalado."
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "Pasta de instalação"
!define MUI_WELCOMEPAGE_TEXT "$WelcomeText"
!define MUI_FINISHPAGE_TEXT "O PACA Agente foi instalado e o serviço ${SVC_NAME} está no ar.$\r$\n$\r$\nEste servidor não tem painel web: ele é operado pelo PACA principal, em Configurações > Servidores Remotos, com o endereço e o token mostrados na tela anterior.$\r$\n$\r$\nClique em Concluir para fechar o instalador."

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "license.txt"
!define MUI_PAGE_CUSTOMFUNCTION_PRE DirectoryPagePre
!insertmacro MUI_PAGE_DIRECTORY
Page custom ConfigPage ConfigPageLeave
!insertmacro MUI_PAGE_INSTFILES
Page custom TokenPage
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "PortugueseBR"
!insertmacro MUI_LANGUAGE "English"

; ---------- Detecção de instalação existente ----------
; Retorna 1 em $R9 se $R8 é uma pasta de instalação do PACA Agente (nssm.exe + o script de serviço do agente;
; assim a pasta de um PACA principal nunca é confundida com a do agente).
Function IsAgentDir
  StrCpy $R9 0
  StrCmp $R8 "" done
  IfFileExists "$R8\nssm.exe" 0 done
  IfFileExists "$R8\scripts\install-agent-service.cmd" 0 done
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

  ; 1. Chave própria do agente
  ReadRegStr $R8 HKLM "${AGENT_KEY}" "InstallDir"
  Call IsAgentDir
  StrCmp $R9 1 found

  ; 2. Serviço NSSM: AppDirectory = <pasta>\app
  ReadRegStr $R8 HKLM "${SVC_PARAMS_KEY}" "AppDirectory"
  StrCpy $R7 "\app"
  Call TrimSuffix
  Call IsAgentDir
  StrCmp $R9 1 found

  ; 3. Pasta padrão
  StrCpy $R8 $INSTDIR
  Call IsAgentDir
  StrCmp $R9 1 found
  Return

  found:
    StrCpy $INSTDIR $R8
    StrCpy $IsUpgrade 1
FunctionEnd

Function .onInit
  StrCpy $PortValue "1010"
  StrCpy $IpValue ""
  Call DetectExistingInstall
  ${If} $IsUpgrade == 1
    ; Mantém porta e IP do principal da instalação atual
    SetRegView 64
    ReadRegStr $0 HKLM "${AGENT_KEY}" "Port"
    ${If} $0 != ""
      StrCpy $PortValue $0
    ${EndIf}
    ReadRegStr $0 HKLM "${AGENT_KEY}" "PrincipalIp"
    StrCpy $IpValue $0
    StrCpy $WelcomeText "O PACA Agente já está instalado nesta máquina em:$\r$\n$INSTDIR$\r$\n$\r$\nEsta instalação será uma ATUALIZAÇÃO na mesma pasta. O serviço ${SVC_NAME} será parado antes da cópia dos arquivos e religado no final. O token de pareamento e as configurações são mantidos.$\r$\n$\r$\nClique em Avançar para continuar."
  ${Else}
    StrCpy $WelcomeText "Este assistente vai instalar o PACA Agente nesta máquina, como serviço do Windows.$\r$\n$\r$\nO agente permite que o PACA principal opere os serviços e ambientes Protheus DESTE servidor (por exemplo, Homologação ou Desenvolvimento em um servidor separado da Produção).$\r$\n$\r$\nClique em Avançar para continuar."
  ${EndIf}
FunctionEnd

; Na atualização a pasta é a da instalação existente: não pergunta de novo.
Function DirectoryPagePre
  ${If} $IsUpgrade == 1
    Abort
  ${EndIf}
FunctionEnd

; ---------- Página de porta e IP do PACA principal ----------
Function ConfigPage
  !insertmacro MUI_HEADER_TEXT "Acesso do PACA principal" "Porta do agente e, se quiser, o IP do servidor PACA principal."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 4u 100% 12u "Porta do agente (padrão: 1010):"
  Pop $0
  ${NSD_CreateText} 0 18u 120u 12u "$PortValue"
  Pop $PortField

  ${NSD_CreateLabel} 0 40u 100% 12u "IP do servidor PACA principal (recomendado):"
  Pop $0
  ${NSD_CreateText} 0 54u 200u 12u "$IpValue"
  Pop $IpField

  ${NSD_CreateLabel} 0 74u 100% 40u "Com o IP preenchido, o firewall do Windows só deixa o PACA principal alcançar a porta do agente. Em branco, qualquer máquina da rede alcança a porta (ainda é preciso o token para operar). Aceita um IP, uma lista separada por vírgulas ou uma faixa (ex.: 192.168.0.10  ou  192.168.0.0/24)."
  Pop $0

  nsDialogs::Show
FunctionEnd

Function ConfigPageLeave
  ${NSD_GetText} $PortField $PortValue
  ${NSD_GetText} $IpField $IpValue

  ; --- Porta: só dígitos, 1..65535 ---
  StrLen $1 $PortValue
  ${If} $1 == 0
    Goto badPort
  ${EndIf}
  StrCpy $0 0
  portLoop:
    ${If} $0 >= $1
      Goto portRange
    ${EndIf}
    StrCpy $2 $PortValue 1 $0
    Push $2
    Call isDigit
    Pop $2
    ${If} $2 != 1
      Goto badPort
    ${EndIf}
    IntOp $0 $0 + 1
    Goto portLoop
  portRange:
    IntCmpU $PortValue 1 portOk badPort portCont
  portCont:
    IntCmpU $PortValue 65535 portOk portOk badPort
  badPort:
    MessageBox MB_OK|MB_ICONSTOP "Porta inválida. Informe um número entre 1 e 65535."
    Abort
  portOk:

  ; --- IP do principal: vazio ou só dígitos, ponto, vírgula, barra e hífen (sem espaços) ---
  StrLen $1 $IpValue
  StrCpy $0 0
  ipLoop:
    ${If} $0 >= $1
      Goto ipOk
    ${EndIf}
    StrCpy $2 $IpValue 1 $0
    Push $2
    Call isDigit
    Pop $3
    ${If} $3 == 1
      Goto ipNext
    ${EndIf}
    StrCmp $2 "." ipNext
    StrCmp $2 "," ipNext
    StrCmp $2 "/" ipNext
    StrCmp $2 "-" ipNext
    MessageBox MB_OK|MB_ICONSTOP "IP inválido. Use só números, pontos, vírgulas, barra ou hífen (ex.: 192.168.0.10)."
    Abort
  ipNext:
    IntOp $0 $0 + 1
    Goto ipLoop
  ipOk:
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

; ---------- Página do token (depois da instalação) ----------
Function TokenPage
  !insertmacro MUI_HEADER_TEXT "Token de pareamento" "Use este token para cadastrar o servidor no PACA principal."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${If} $TokenText == ""
    ${NSD_CreateLabel} 0 0 100% 60u "O agente ainda não gerou o token (o serviço pode estar demorando para subir). Quando ele subir, o token fica no arquivo agent-token.txt dentro de %PROGRAMDATA%\PACA-Agent (abra como Administrador). Se não aparecer, confira os logs em $INSTDIR\logs."
    Pop $0
  ${Else}
    ${NSD_CreateLabel} 0 0 100% 24u "No PACA principal, abra Configurações > Servidores Remotos, informe um nome, o endereço do agente (http://<IP deste servidor>:$PortValue) e o token abaixo. Selecione e copie (Ctrl+C):"
    Pop $0
    ${NSD_CreateText} 0 30u 100% 12u "$TokenText"
    Pop $1
    SendMessage $1 ${EM_SETREADONLY} 1 0
    ${NSD_CreateLabel} 0 50u 100% 36u "Guarde o token com cuidado: quem o tem opera este servidor. Para trocar o token, apague agent-token.txt e reinicie o serviço ${SVC_NAME}."
    Pop $0
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Section "Instalar PACA Agente" SEC_MAIN
  SetRegView 64
  IfFileExists "$INSTDIR\nssm.exe" isUpgrade freshInstall
  isUpgrade:
    DetailPrint "Atualização detectada em $INSTDIR: parando o serviço ${SVC_NAME}..."
    nsExec::ExecToLog '"$INSTDIR\nssm.exe" stop ${SVC_NAME}'
    Pop $0
    nsExec::ExecToLog 'sc.exe stop ${SVC_NAME}'
    Pop $0
    Sleep 3000
  freshInstall:

  ; --- App compilado (mesmo conteúdo do PACA principal) ---
  RMDir /r "$INSTDIR\app\dist"
  RMDir /r "$INSTDIR\app\scripts"
  RMDir /r "$INSTDIR\app\bin"

  SetOutPath "$INSTDIR\app\dist"
  File /r "content\app\dist\*.*"

  SetOutPath "$INSTDIR\app\scripts"
  File /r "content\app\scripts\*"

  SetOutPath "$INSTDIR\app\node_modules"
  File /r "content\app\node_modules\*"

  SetOutPath "$INSTDIR\app"
  File "content\app\package.json"

  ; --- advpls (TDS-CLI) embarcado: o agente aplica patch/fonte neste servidor ---
  SetOutPath "$INSTDIR\app\bin\advpls"
  File /r "content\app\bin\advpls\*"

  ; --- advpls 2.1 embarcado (Inspetor de Objetos) ---
  SetOutPath "$INSTDIR\app\bin\advpls21"
  File /r "content\app\bin\advpls21\*"

  ; --- Postgres clients embarcados 15/16/17 (Réplica de Base neste servidor) ---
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

  ; --- Scripts de serviço do agente (install/remove) ---
  SetOutPath "$INSTDIR\scripts"
  File "content\scripts\install-agent-service.cmd"
  File "content\scripts\remove-agent-service.cmd"

  SetOutPath "$INSTDIR"
  File "content\paca.ico"

  CreateDirectory "$INSTDIR\logs"

  ; --- Registra em Programas e Recursos ---
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "PACA Agente - Protheus Administration & Control Agent"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "1.4.72"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "PACA"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\paca.ico,0"
  WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${AGENT_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "${AGENT_KEY}" "Port" "$PortValue"
  WriteRegStr HKLM "${AGENT_KEY}" "PrincipalIp" "$IpValue"
  WriteRegStr HKLM "${UNINST_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1

  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; --- Instala e inicia o serviço (também cria a regra de firewall) ---
  DetailPrint "Instalando serviço Windows '${SVC_NAME}' na porta $PortValue..."
  nsExec::ExecToLog '"$INSTDIR\scripts\install-agent-service.cmd" "$INSTDIR" "$PortValue" "$IpValue"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "ATENÇÃO: falha ao instalar o serviço. Veja o log em $INSTDIR\logs."
  ${EndIf}

  ; --- Espera o agente gerar (ou já ter) o token de pareamento e lê para mostrar na próxima tela ---
  ; O instalador roda como Administrador, então consegue ler o arquivo (só SYSTEM/Administradores leem).
  DetailPrint "Aguardando o agente gerar o token de pareamento..."
  StrCpy $TokenText ""
  ReadEnvStr $R0 "PROGRAMDATA"
  StrCpy $R1 0
  tokenLoop:
    IfFileExists "$R0\PACA-Agent\agent-token.txt" 0 tokenWait
    ClearErrors
    FileOpen $R2 "$R0\PACA-Agent\agent-token.txt" r
    IfErrors tokenWait
    FileRead $R2 $TokenText
    FileClose $R2
    StrCmp $TokenText "" tokenWait tokenRead
  tokenWait:
    IntOp $R1 $R1 + 1
    IntCmp $R1 45 tokenGiveUp 0 tokenGiveUp
    Sleep 1000
    Goto tokenLoop
  tokenRead:
    ; tira CR/LF do fim
    tokenTrim:
      StrCpy $R3 $TokenText 1 -1
      StrCmp $R3 "$\r" tokenCut
      StrCmp $R3 "$\n" tokenCut
      Goto tokenDone
    tokenCut:
      StrCpy $TokenText $TokenText -1
      Goto tokenTrim
  tokenGiveUp:
    StrCpy $TokenText ""
  tokenDone:
SectionEnd

Section "Uninstall"
  SetRegView 64
  ; Para e remove o serviço primeiro — falhas aqui NUNCA abortam a desinstalação
  DetailPrint "Removendo serviço Windows '${SVC_NAME}'..."
  nsExec::ExecToLog '"$INSTDIR\scripts\remove-agent-service.cmd" "$INSTDIR"'
  Pop $0
  nsExec::ExecToLog 'sc.exe stop ${SVC_NAME}'
  Pop $0
  nsExec::ExecToLog 'sc.exe delete ${SVC_NAME}'
  Pop $0

  DetailPrint "Removendo regra de firewall..."
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="${FW_RULE}"'
  Pop $0

  ; --- Remove registros — SEMPRE executa, independente de falhas anteriores ---
  DetailPrint "Removendo registros de desinstalação..."
  SetRegView 64
  DeleteRegKey HKLM "${UNINST_KEY}"
  SetRegView 32
  DeleteRegKey HKLM "${UNINST_KEY}"
  SetRegView 64
  DeleteRegKey HKLM "${AGENT_KEY}"
  SetRegView 32
  DeleteRegKey HKLM "${AGENT_KEY}"
  SetRegView 64

  ; Remove arquivos
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\scripts"
  Delete "$INSTDIR\nssm.exe"
  Delete "$INSTDIR\paca.ico"
  Delete "$INSTDIR\uninstall.exe"
  Delete "$INSTDIR\logs\paca-agent.out.log"
  Delete "$INSTDIR\logs\paca-agent.err.log"
  RMDir "$INSTDIR\logs"
  RMDir /r "$INSTDIR"

  ; Os dados (banco de auditoria, token) ficam em %PROGRAMDATA%\PACA-Agent e são preservados por padrão.
  ReadEnvStr $1 "PROGRAMDATA"
  MessageBox MB_YESNO "Os dados do agente em $1\PACA-Agent (auditoria e token de pareamento) foram preservados. Deseja apagá-los também?" IDYES deldata IDNO nodata
  deldata:
    RMDir /r "$1\PACA-Agent"
  nodata:
SectionEnd
