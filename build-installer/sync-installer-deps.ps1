#Requires -Version 5.1
<#
  sync-installer-deps.ps1 - Garante que build-installer/content/app/node_modules
  reflita exatamente as dependencies de producao do package.json raiz.

  Causa raiz do bug "Cannot find module 'uuid'": a correcao anterior copiou
  uuid apenas para C:\Program Files\PACA\app\node_modules (instalacao viva),
  mas esqueceu build-installer/content/app/node_modules (fonte do instalador).
  Sao DUAS copias independentes - corrigir uma nao corrige a outra.

  Este script elimina a classe inteira de bugs:
    1. Copia package.json (e package-lock.json) da raiz para build-installer/content/app
    2. Reinstala node_modules de producao nessa pasta via npm install --omit=dev
  #>
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$root = Resolve-Path (Join-Path $PSScriptRoot "..")
$installerApp = Join-Path $root "build-installer\content\app"
$srcPackageJson = Join-Path $root "package.json"
$srcPackageLock = Join-Path $root "package-lock.json"
$dstPackageJson = Join-Path $installerApp "package.json"
$dstPackageLock = Join-Path $installerApp "package-lock.json"

if (-not (Test-Path $srcPackageJson)) { throw "package.json nao encontrado em $srcPackageJson" }
if (-not (Test-Path $installerApp)) { throw "Pasta nao encontrada: $installerApp" }

Write-Host "== sync-installer-deps ==" -ForegroundColor Cyan
Write-Host "Raiz: $root"
Write-Host "Destino: $installerApp"

# 1. Sincroniza package.json / package-lock.json
Write-Host "[1/3] Copiando package.json..." -ForegroundColor Cyan
Copy-Item -LiteralPath $srcPackageJson -Destination $dstPackageJson -Force
Write-Host "  -> $dstPackageJson" -ForegroundColor Green

if (Test-Path $srcPackageLock) {
  Write-Host "[1/3] Copiando package-lock.json..." -ForegroundColor Cyan
  Copy-Item -LiteralPath $srcPackageLock -Destination $dstPackageLock -Force
  Write-Host "  -> $dstPackageLock" -ForegroundColor Green
} else {
  Write-Host "[1/3] Aviso: package-lock.json nao encontrado na raiz, pulando copia." -ForegroundColor Yellow
}

# Tambem sincroniza content/app/package.json se existir (legado / compat)
$legacyApp = Join-Path $root "content\app"
if (Test-Path $legacyApp) {
  Write-Host "[1/3] Sincronizando content/app/package.json (legado)..." -ForegroundColor Cyan
  Copy-Item -LiteralPath $srcPackageJson -Destination (Join-Path $legacyApp "package.json") -Force
  if (Test-Path $srcPackageLock) {
    Copy-Item -LiteralPath $srcPackageLock -Destination (Join-Path $legacyApp "package-lock.json") -Force
  }
}

# 2. Reinstala node_modules de producao no prefix do instalador
Write-Host "[2/3] Reinstalando dependencias de producao em $installerApp ..." -ForegroundColor Cyan
Write-Host "  Comando: npm install --omit=dev (prefix $installerApp)" -ForegroundColor DarkGray
Push-Location $installerApp
try {
  # Usa npm ci se houver lock (reproduzivel e mais rapido), senao npm install
  # --ignore-scripts evita falha de better-sqlite3 sem VS (usa prebuilds NAPI)
  if (Test-Path $dstPackageLock) {
    Write-Host "  -> npm ci --omit=dev --ignore-scripts" -ForegroundColor DarkGray
    $out = & npm ci --omit=dev --ignore-scripts 2>&1 | Out-String
  } else {
    Write-Host "  -> npm install --omit=dev --ignore-scripts" -ForegroundColor DarkGray
    $out = & npm install --omit=dev --ignore-scripts 2>&1 | Out-String
  }
  Write-Host $out
  if ($LASTEXITCODE -ne 0) { throw "npm install falhou (exit $LASTEXITCODE)" }
  Write-Host "[2/3] npm install OK" -ForegroundColor Green
} finally { Pop-Location }

# 3. Validacao
Write-Host "[3/3] Validando..." -ForegroundColor Cyan
$prodDeps = (Get-Content $srcPackageJson | ConvertFrom-Json).dependencies
if (-not $prodDeps) { throw "Nenhuma dependencies encontrada em package.json" }
$missing = @()
foreach ($dep in $prodDeps.PSObject.Properties.Name) {
  $depPath = Join-Path $installerApp "node_modules\$dep"
  if (-not (Test-Path $depPath)) {
    $missing += $dep
    Write-Host "  FALTANDO: $dep" -ForegroundColor Red
  } else {
    Write-Host "  OK: $dep" -ForegroundColor Green
  }
}
if ($missing.Count -gt 0) {
  throw "Dependencias faltando em build-installer/content/app/node_modules: $($missing -join ', ')"
}
Write-Host "[3/3] Validacao OK - todas as dependencies presentes." -ForegroundColor Green
Write-Host "== sync-installer-deps concluido ==" -ForegroundColor Green
