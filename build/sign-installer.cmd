@echo off
rem ============================================================
rem  PACA - Assinatura de codigo (Code Signing)
rem  Uso: sign-installer.cmd ^"C:\caminho\pto.pfx^" [senha] ^[pasta-do-exe^]
rem  Ex.: sign-installer.cmd "C:\certs\paca.pfx" MinhaSenha "C:\IA\PACA\build-installer\out"
rem ============================================================
setlocal EnableExtensions

set "PFX=%~1"
set "PASS=%~2"
set "OUTDIR=%~3"
if "%OUTDIR%"=="" set "OUTDIR=C:\IA\PACA\build-installer\out"

if "%PFX%"=="" goto usage

:encontrar_signtool
set "SIGNTOOL="
for /d %%D in ("C:\Program Files (x86)\Windows Kits\10\bin\10.0.*" "C:\Program Files (x86)\Windows Kits\11\bin\10.0.*") do (
    if exist "%%~D\x64\signtool.exe" set "SIGNTOOL=%%~D\x64\signtool.exe"
)
if not defined SIGNTOOL (
    echo [ERRO] signtool.exe nao encontrado.
    echo        Instale o "Windows SDK" e marque a opcao "Windows SDK for Desktop Apps".
    echo        https://developer.microsoft.com/windows/downloads/windows-sdk/
    exit /b 1
)
echo [PACA] usando signtool: %SIGNTOOL%

:assinar
echo [PACA] Assinando o instalador...
"%SIGNTOOL%" sign /n "AUTHENTICODE" ^
    /fd SHA256 ^
    /tr http://timestamp.digicert.com ^
    /td SHA256 ^
    /f "%PFX%" ^
    /p "%PASS%" ^
    /v ^
    "%OUTDIR%\PACA-Setup.exe"

if errorlevel 1 (
    echo [ERRO] Falha na assinatura.
    echo        Se o certificado usa hardware/HSM ou nao tem exportacao de chave,
    echo        use o modo /sha1 com o thumbprint do certificado ja instalado.
    exit /b 1
)

echo [OK] Instalador assinado.
echo.

:verificar
echo [PACA] Verificando assinatura...
"%SIGNTOOL%" verify /pa /v "%OUTDIR%\PACA-Setup.exe"
exit /b 0

:usage
echo [PACA] Uso:
echo        sign-installer.cmd "C:\caminho\pto.pfx" "senha" ["pasta-do-exe"]
echo.
echo        - PFX:     arquivo do certificado (contem chave privada)
echo        - senha:   senha do PFX
echo        - pasta:   (opcional) onde esta o PACA-Setup.exe
exit /b 1