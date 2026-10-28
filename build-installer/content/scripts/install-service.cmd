@echo off
rem PACA - instala o servico Windows via NSSM
setlocal
set "INSTDIR=%~1"
set "PORT=%~2"
if "%INSTDIR%"=="" goto usage
if "%PORT%"=="" set "PORT=1010"

set "NSSM=%INSTDIR%\nssm.exe"
set "NODE=%INSTDIR%\runtime\node.exe"
set "APP=%INSTDIR%\app\dist\main.js"
set "SVC=PACA"

if not exist "%NSSM%" goto missing
if not exist "%NODE%" goto missing
if not exist "%APP%" goto missing

"%NSSM%" stop %SVC% >nul 2>&1
"%NSSM%" remove %SVC% confirm >nul 2>&1
rem Fallback para migracao de PACAService.exe legado: tenta remover via sc/InstallUtil
sc.exe stop %SVC% >nul 2>&1
"%windir%\Microsoft.NET\Framework64\v4.0.30319\InstallUtil.exe" /u "%INSTDIR%\PACAService.exe" >nul 2>&1
sc.exe delete %SVC% >nul 2>&1

"%NSSM%" install %SVC% "%NODE%" >nul 2>&1
if errorlevel 1 goto failed

rem AppParameters recebe o caminho do main.js com aspas literais embutidas,
rem para suportar espacos no caminho instalado (ex.: "C:\Program Files\PACA\...\main.js").
rem No cmd, triplas aspas """valor""" passam aspas literal como parte do argumento.
"%NSSM%" set %SVC% AppParameters """%APP%""" >nul 2>&1
if errorlevel 1 goto failed

"%NSSM%" set %SVC% AppDirectory "%INSTDIR%\app" >nul
"%NSSM%" set %SVC% AppStdout "%INSTDIR%\logs\paca.out.log" >nul
"%NSSM%" set %SVC% AppStderr "%INSTDIR%\logs\paca.err.log" >nul
rem Rotacao dos logs stdout/stderr (sem isso crescem sem limite): 10 MB, rotaciona com o servico rodando.
"%NSSM%" set %SVC% AppRotateFiles 1 >nul
"%NSSM%" set %SVC% AppRotateOnline 1 >nul
"%NSSM%" set %SVC% AppRotateBytes 10485760 >nul
"%NSSM%" set %SVC% DisplayName "PACA - Protheus Administration & Control Agent" >nul
"%NSSM%" set %SVC% Description "Administracao e controle de ambientes Protheus. Monitora, agenda e audita operacoes no servidor local." >nul
"%NSSM%" set %SVC% Start SERVICE_AUTO_START >nul
"%NSSM%" set %SVC% AppExit Default Restart >nul
"%NSSM%" set %SVC% AppThrottle 1500 >nul
"%NSSM%" set %SVC% AppRestartDelay 5000 >nul
"%NSSM%" set %SVC% AppEnvironmentExtra "PACA_DATA_DIR=%PROGRAMDATA%\PACA" "PACA_PORT=%PORT%" "PACA_HOST=0.0.0.0" >nul

rem --- Regra de firewall para permitir acesso pela rede ---
netsh advfirewall firewall add rule name="PACA Web Panel" dir=in action=allow protocol=TCP localport=%PORT% >nul 2>&1

"%NSSM%" start %SVC% >nul 2>&1
if errorlevel 1 goto failed

echo [PACA] Servico instalado e iniciado na porta %PORT%.
exit /b 0

:failed
echo [PACA] ERRO ao instalar o servico.
exit /b 1

:missing
echo [PACA] ERRO: arquivo obrigatorio nao encontrado em "%INSTDIR%".
exit /b 1

:usage
echo [PACA] Uso: install-service.cmd "C:\Program Files\PACA" [porta]
exit /b 1
