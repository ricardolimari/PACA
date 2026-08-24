@echo off
rem PACA - instala o servico Windows via PACAService.exe (wrapper C# nativo)
setlocal
set "INSTDIR=%~1"
set "PORT=%~2"
if "%INSTDIR%"=="" goto usage
if "%PORT%"=="" set "PORT=1010"

set "SVC_EXE=%INSTDIR%\PACAService.exe"
set "NODE=%INSTDIR%\runtime\node.exe"
set "APP=%INSTDIR%\app\dist\main.js"
set "SVC=PACA"

if not exist "%SVC_EXE%" goto missing
if not exist "%NODE%" goto missing
if not exist "%APP%" goto missing

rem Install service using InstallUtil (requires admin)
"%windir%\Microsoft.NET\Framework64\v4.0.30319\InstallUtil.exe" /i "%SVC_EXE%" >nul 2>&1
if errorlevel 1 goto failed

rem Configure service environment via registry
reg add "HKLM\SYSTEM\CurrentControlSet\Services\%SVC%\Parameters" /v AppEnvironmentExtra /t REG_MULTI_SZ /d "PACA_DATA_DIR=%PROGRAMDATA%\PACA\0PACA_PORT=%PORT%\0PACA_HOST=0.0.0.0\0" /f >nul 2>&1

rem --- Regra de firewall para permitir acesso pela rede ---
netsh advfirewall firewall add rule name="PACA Web Panel" dir=in action=allow protocol=TCP localport=%PORT% >nul 2>&1

rem Start service
net start %SVC% >nul 2>&1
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
