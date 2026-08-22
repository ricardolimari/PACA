@echo off
echo Executando correcao de encoding do PACA instalado...
echo Requer permissao de Administrador (UAC)
powershell -ExecutionPolicy Bypass -Command "Start-Process powershell -ArgumentList '-ExecutionPolicy Bypass -File C:\IA\PACA\fix-paca-installed.ps1' -Verb RunAs -Wait"
pause