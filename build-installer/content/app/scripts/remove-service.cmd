@echo off
rem PACA - remove o servico Windows via NSSM
setlocal
set "INSTDIR=%~1"
if "%INSTDIR%"=="" goto usage

set "NSSM=%INSTDIR%\nssm.exe"
set "SVC=PACA"

if not exist "%NSSM%" goto trySc

"%NSSM%" stop %SVC% >nul 2>&1
"%NSSM%" remove %SVC% confirm >nul 2>&1
goto firewall

:trySc
rem Fallback se nssm nao existe (migracao PACAService)
sc.exe stop %SVC% >nul 2>&1
"%windir%\Microsoft.NET\Framework64\v4.0.30319\InstallUtil.exe" /u "%INSTDIR%\PACAService.exe" >nul 2>&1
sc.exe delete %SVC% >nul 2>&1

:firewall
netsh advfirewall firewall delete rule name="PACA Web Panel" >nul 2>&1

echo [PACA] Servico removido.
exit /b 0

:usage
echo [PACA] Uso: remove-service.cmd "C:\PACA"
exit /b 1
