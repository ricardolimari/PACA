@echo off
rem PACA - remove o servico Windows via NSSM
setlocal
set "INSTDIR=%~1"
if "%INSTDIR%"=="" goto usage

set "NSSM=%INSTDIR%\nssm.exe"
set "SVC=PACA"

if not exist "%NSSM%" goto missing

"%NSSM%" stop %SVC% >nul 2>&1
"%NSSM%" remove %SVC% confirm >nul 2>&1

echo [PACA] Servico removido.
exit /b 0

:missing
echo [PACA] Aviso: nssm.exe nao encontrado em "%INSTDIR%" (servico pode ja ter sido removido).
exit /b 0

:usage
echo [PACA] Uso: remove-service.cmd "C:\PACA"
exit /b 1
