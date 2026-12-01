@echo off
rem PACA Agente - remove o servico Windows "PACA-Agent" via NSSM
setlocal
set "INSTDIR=%~1"
if "%INSTDIR%"=="" goto usage

set "NSSM=%INSTDIR%\nssm.exe"
set "SVC=PACA-Agent"

if not exist "%NSSM%" goto trySc

"%NSSM%" stop %SVC% >nul 2>&1
"%NSSM%" remove %SVC% confirm >nul 2>&1
goto firewall

:trySc
sc.exe stop %SVC% >nul 2>&1
sc.exe delete %SVC% >nul 2>&1

:firewall
netsh advfirewall firewall delete rule name="PACA Agent" >nul 2>&1

echo [PACA Agente] Servico removido.
exit /b 0

:usage
echo [PACA Agente] Uso: remove-agent-service.cmd "C:\PACA-Agent"
exit /b 1
