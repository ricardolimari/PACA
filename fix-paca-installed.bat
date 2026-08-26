@echo off
:: Wrapper para fix-paca-installed.ps1 - clique com botão direito -> Executar como administrador
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0fix-paca-installed.ps1"
pause
