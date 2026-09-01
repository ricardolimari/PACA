#Requires -RunAsAdministrator
<#
  deploy-local.ps1 — Deploy local único do PACA
  Sequência (corrigida — serviço parado ANTES de qualquer cópia):
    1. npm run build
    2. sc.exe stop PACA  (parar ANTES de tocar em arquivos em uso)
    3. Sincroniza build-installer/content/app/node_modules (fonte do instalador)
       + sincroniza C:\Program Files\PACA\app\node_modules (instalação viva)
       — são DUAS cópias independentes, corrigir uma não corrige a outra
       — ambas agora ocorrem com serviço parado para evitar robocopy código 9
    4. Apagar C:\Program Files\PACA\app\dist por completo
    5. Copiar dist\ novo para lá
    6. sc.exe start PACA + verificar RUNNING via sc.exe query
#>
# --- Encoding: força UTF-8 no console (corrige "SincronizandÃ¡/cÃ³digo" no PowerShell 5.1) ---
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { [Console]::InputEncoding  = [System.Text.Encoding]::UTF8 } catch {}
try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { chcp 65001 | Out-Null } catch {}

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Test-Administrator {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $p = New-Object Security.Principal.WindowsPrincipal($id)
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-Administrator)) {
  Write-Host "ERRO: Este script precisa ser executado como Administrador." -ForegroundColor Red
  Write-Host "  Clique com botão direito no PowerShell -> Executar como administrador e rode novamente:" -ForegroundColor Yellow
  Write-Host "    powershell -ExecutionPolicy Bypass -File `"$PSScriptRoot\deploy-local.ps1`"" -ForegroundColor Yellow
  exit 1
}

$projectRoot = $PSScriptRoot
if (-not (Test-Path (Join-Path $projectRoot "package.json"))) {
  # Fallback: se executado de outro cwd, tenta C:\IA\PACA
  if (Test-Path "C:\IA\PACA\package.json") { $projectRoot = "C:\IA\PACA" }
}
$distSrc = Join-Path $projectRoot "dist"
$distDst = "C:\Program Files\PACA\app\dist"

Write-Host "== PACA deploy-local ==" -ForegroundColor Cyan
Write-Host "Projeto: $projectRoot"
Write-Host "Origem : $distSrc"
Write-Host "Destino: $distDst"
Write-Host ""

# 1. Build
Write-Host "[1/6] npm run build ..." -ForegroundColor Cyan
Push-Location $projectRoot
try {
  $buildOut = & npm run build 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) {
    Write-Host $buildOut -ForegroundColor Red
    throw "npm run build falhou (exit $LASTEXITCODE)"
  }
  Write-Host $buildOut
  Write-Host "[1/6] build OK" -ForegroundColor Green
} finally { Pop-Location }

if (-not (Test-Path $distSrc)) { throw "dist\ não encontrado após build: $distSrc" }

# 2. Parar serviço ANTES de qualquer cópia de arquivo (corrige robocopy código 9)
#    Arquivos em uso (ex. better-sqlite3 .node) não podem ser sobrescritos com serviço RUNNING.
Write-Host "[2/6] Parando serviço PACA (sc.exe stop PACA) ..." -ForegroundColor Cyan
& sc.exe stop PACA | Out-Null
Start-Sleep -Seconds 3
$stopped = $false
for ($i=0; $i -lt 10; $i++) {
  $q = & sc.exe query PACA 2>&1 | Out-String
  if ($q -match "STOPPED") { $stopped = $true; break }
  if ($q -match "1056|1062") { $stopped = $true; break } # já parado
  Start-Sleep -Seconds 1
}
if (-not $stopped) { Write-Host "Aviso: serviço pode ainda estar em STOP_PENDING, prosseguindo..." -ForegroundColor Yellow }
else { Write-Host "[2/6] serviço parado" -ForegroundColor Green }

# 3. Sincroniza node_modules — DUAS cópias independentes (com serviço parado)
#     (a) build-installer/content/app/node_modules → fonte do instalador NSIS
#     (b) C:\Program Files\PACA\app\node_modules  → instalação viva
#     Corrigir (a) não corrige (b) e vice-versa. deploy-local deve garantir ambas.
Write-Host "[3/6] Sincronizando dependências de produção..." -ForegroundColor Cyan
$syncScript = Join-Path $projectRoot "build-installer\sync-installer-deps.ps1"
if (Test-Path $syncScript) {
  Write-Host "  -> $syncScript" -ForegroundColor DarkGray
  & powershell -ExecutionPolicy Bypass -File $syncScript
  if ($LASTEXITCODE -ne 0) { throw "sync-installer-deps.ps1 falhou (exit $LASTEXITCODE)" }
  Write-Host "[3/6] build-installer/content/app/node_modules sincronizado" -ForegroundColor Green
} else {
  Write-Host "  Aviso: $syncScript não encontrado, pulando sincronização do instalador." -ForegroundColor Yellow
}
# Sincroniza instalação viva (C:\Program Files\PACA\app) via robocopy a partir da
# fonte canônica build-installer/content/app/node_modules (já validada acima)
$installerNodeModules = Join-Path $projectRoot "build-installer\content\app\node_modules"
$liveAppDir = "C:\Program Files\PACA\app"
$liveNodeModules = Join-Path $liveAppDir "node_modules"
$livePackageJson = Join-Path $liveAppDir "package.json"
if (Test-Path $installerNodeModules) {
  Write-Host "  Sincronizando $liveNodeModules a partir de build-installer/content/app/node_modules..." -ForegroundColor Cyan
  # Garante package.json atualizado na instalação viva
  Copy-Item -LiteralPath (Join-Path $projectRoot "package.json") -Destination $livePackageJson -Force
  if (Test-Path (Join-Path $projectRoot "package-lock.json")) {
    Copy-Item -LiteralPath (Join-Path $projectRoot "package-lock.json") -Destination (Join-Path $liveAppDir "package-lock.json") -Force
  }
  # Robocopy espelha node_modules de produção (validado) para a instalação viva
  & robocopy $installerNodeModules $liveNodeModules /E /NFL /NDL /NJH /NP /R:2 /W:1 | Out-Null
  $rc = $LASTEXITCODE
  if ($rc -ge 8) { throw "robocopy node_modules falhou com código $rc" }
  Write-Host "[3/6] Instalação viva node_modules sincronizada (robocopy código $rc)" -ForegroundColor Green
} else {
  Write-Host "  Aviso: $installerNodeModules não existe, não foi possível sincronizar instalação viva." -ForegroundColor Yellow
}

# 4. Apagar destino por completo
Write-Host "[4/6] Apagando $distDst ..." -ForegroundColor Cyan
if (Test-Path $distDst) {
  # robocopy espelho vazio ou Remove-Item -Force
  try { Remove-Item -LiteralPath $distDst -Recurse -Force -ErrorAction Stop } catch {
    Write-Host "  Remove-Item falhou, tentando robocopy /MIR ..." -ForegroundColor Yellow
    $empty = Join-Path $env:TEMP "paca-empty-$(Get-Random)"
    New-Item -ItemType Directory -Path $empty -Force | Out-Null
    & robocopy $empty $distDst /MIR /NFL /NDL /NJH /NJS /R:1 /W:1 | Out-Null
    Remove-Item $empty -Force
    if (Test-Path $distDst) { Remove-Item -LiteralPath $distDst -Recurse -Force -ErrorAction SilentlyContinue }
  }
}
if (Test-Path $distDst) { throw "Falha ao apagar $distDst" }
Write-Host "[4/6] apagado" -ForegroundColor Green

# 5. Copiar dist\ novo
Write-Host "[5/6] Copiando $distSrc -> $distDst ..." -ForegroundColor Cyan
& robocopy $distSrc $distDst /E /NFL /NDL /NJH /NP /R:2 /W:1 | Out-Null
$rc = $LASTEXITCODE
if ($rc -ge 8) { throw "robocopy falhou com código $rc" }
if (-not (Test-Path (Join-Path $distDst "web\static\index.html"))) { throw "index.html não encontrado no destino após cópia" }
Write-Host "[5/6] cópia OK (robocopy código $rc)" -ForegroundColor Green

# 6. Iniciar serviço
Write-Host "[6/6] Iniciando serviço PACA (sc.exe start PACA) ..." -ForegroundColor Cyan
& sc.exe start PACA | Out-Null
Start-Sleep -Seconds 3

# Verificar RUNNING
Write-Host "[6/6] Verificando serviço ..." -ForegroundColor Cyan
$running = $false
$finalOutput = ""
for ($i=0; $i -lt 15; $i++) {
  $q = & sc.exe query PACA 2>&1 | Out-String
  $finalOutput = $q
  if ($q -match "RUNNING") { $running = $true; break }
  Start-Sleep -Seconds 1
}
Write-Host $finalOutput
if (-not $running) {
  Write-Host "ERRO: serviço PACA não está RUNNING após deploy." -ForegroundColor Red
  exit 1
}
Write-Host "== deploy-local concluído: PACA RUNNING ==" -ForegroundColor Green
Write-Host "Teste em: http://127.0.0.1:1010/?v=$(Get-Date -Format 'HHmmss')  (Ctrl+F5 para hard refresh)" -ForegroundColor Cyan