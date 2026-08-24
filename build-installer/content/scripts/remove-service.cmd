@echo off
rem PACA - remove o servico Windows via PACAService.exe
setlocal
set "INSTDIR=%~1"
if "%INSTDIR%"=="" goto usage

set "SVC_EXE=%INSTDIR%\PACAService.exe"
set "SVC=PACA"

if not exist "%SVC_EXE%" goto missing

rem Stop service
net stop %SVC% >nul 2>&1

rem Uninstall service using InstallUtil
"%windir%\Microsoft.NET\Framework64\v4.0.30319\InstallUtil.exe" /u "%SVC_EXE%" >nul 2>&1

rem --- Remove regra de firewall ---
netsh advfirewall firewall delete rule name="PACA Web Panel" >nul 2>&1

echo [PACA] Servico removido.
exit /b 0

:missing
echo [PACA] Aviso: PACAService.exe nao encontrado em "%INSTDIR%" (servico pode ja ter sido removido).
exit /b 0

:usage
echo [PACA] Uso: remove-service.cmd "C:\PACA"
exit /b 1
