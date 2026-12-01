@echo off
rem PACA Agente - instala o servico Windows "PACA-Agent" via NSSM (modo agente: sem painel, so atende o PACA principal)
setlocal
set "INSTDIR=%~1"
set "PORT=%~2"
set "REMOTEIP=%~3"
if "%INSTDIR%"=="" goto usage
if "%PORT%"=="" set "PORT=1010"

set "NSSM=%INSTDIR%\nssm.exe"
set "NODE=%INSTDIR%\runtime\node.exe"
set "APP=%INSTDIR%\app\dist\main.js"
set "SVC=PACA-Agent"
set "FWRULE=PACA Agent"

if not exist "%NSSM%" goto missing
if not exist "%NODE%" goto missing
if not exist "%APP%" goto missing

"%NSSM%" stop %SVC% >nul 2>&1
"%NSSM%" remove %SVC% confirm >nul 2>&1

"%NSSM%" install %SVC% "%NODE%" >nul 2>&1
if errorlevel 1 goto failed

rem AppParameters recebe o caminho do main.js com aspas literais embutidas (suporta espacos no caminho).
"%NSSM%" set %SVC% AppParameters """%APP%""" >nul 2>&1
if errorlevel 1 goto failed

"%NSSM%" set %SVC% AppDirectory "%INSTDIR%\app" >nul
"%NSSM%" set %SVC% AppStdout "%INSTDIR%\logs\paca-agent.out.log" >nul
"%NSSM%" set %SVC% AppStderr "%INSTDIR%\logs\paca-agent.err.log" >nul
rem Rotacao dos logs stdout/stderr: 10 MB, rotaciona com o servico rodando.
"%NSSM%" set %SVC% AppRotateFiles 1 >nul
"%NSSM%" set %SVC% AppRotateOnline 1 >nul
"%NSSM%" set %SVC% AppRotateBytes 10485760 >nul
"%NSSM%" set %SVC% DisplayName "PACA Agente - Protheus Administration & Control Agent" >nul
"%NSSM%" set %SVC% Description "Agente do PACA: permite que o PACA principal opere os servicos e ambientes Protheus deste servidor." >nul
"%NSSM%" set %SVC% Start SERVICE_AUTO_START >nul
"%NSSM%" set %SVC% AppExit Default Restart >nul
"%NSSM%" set %SVC% AppThrottle 1500 >nul
"%NSSM%" set %SVC% AppRestartDelay 5000 >nul
rem Dados do agente ficam em %PROGRAMDATA%\PACA-Agent (separados de um PACA principal na mesma maquina).
"%NSSM%" set %SVC% AppEnvironmentExtra "PACA_MODE=agent" "PACA_DATA_DIR=%PROGRAMDATA%\PACA-Agent" "PACA_PORT=%PORT%" "PACA_HOST=0.0.0.0" >nul

rem --- Regra de firewall: so o PACA principal (se o IP foi informado) alcanca a porta do agente ---
netsh advfirewall firewall delete rule name="%FWRULE%" >nul 2>&1
if "%REMOTEIP%"=="" (
  netsh advfirewall firewall add rule name="%FWRULE%" dir=in action=allow protocol=TCP localport=%PORT% >nul 2>&1
) else (
  netsh advfirewall firewall add rule name="%FWRULE%" dir=in action=allow protocol=TCP localport=%PORT% remoteip=%REMOTEIP% >nul 2>&1
)

"%NSSM%" start %SVC% >nul 2>&1
if errorlevel 1 goto failed

echo [PACA Agente] Servico instalado e iniciado na porta %PORT%.
exit /b 0

:failed
echo [PACA Agente] ERRO ao instalar o servico.
exit /b 1

:missing
echo [PACA Agente] ERRO: arquivo obrigatorio nao encontrado em "%INSTDIR%".
exit /b 1

:usage
echo [PACA Agente] Uso: install-agent-service.cmd "C:\Program Files\PACA-Agent" [porta] [ip-do-principal]
exit /b 1
