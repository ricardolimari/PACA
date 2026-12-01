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
    5. Copiar dist\ novo para lá (+ verificação de integridade pós-cópia)
    6. sc.exe start PACA + verificar RUNNING via sc.exe query
#>
# --- Encoding: força UTF-8 no console (corrige "SincronizandÃ¡/cÃ³digo" no PowerShell 5.1) ---
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { [Console]::InputEncoding  = [System.Text.Encoding]::UTF8 } catch {}
try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { chcp 65001 | Out-Null } catch {}

# --- Log em arquivo: o Agendador de Tarefas NÃO captura stdout — sem transcript,
#     uma falha do deploy agendado é invisível (já custou horas de diagnóstico).
#     A transcrição é best-effort: nunca bloqueia o deploy por si só. ---
try {
  $logDir = Join-Path $PSScriptRoot "logs"
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
  Start-Transcript -Path (Join-Path $logDir ("deploy-local-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))) | Out-Null
} catch {}

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# O npm escreve "npm notice ... To update run: npm install -g npm@X" no STDERR quando sai versão nova. No Windows
# PowerShell 5.1 com ErrorActionPreference=Stop isso vira NativeCommandError e derruba o deploy (aconteceu em
# 03/11/2026, "Último resultado: 1" sem nenhuma falha real). Desliga o aviso para o npm e os scripts filhos.
$env:NPM_CONFIG_UPDATE_NOTIFIER = "false"
$env:NO_UPDATE_NOTIFIER = "1"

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
  # stderr do npm (avisos) não pode derrubar o deploy: o que vale é o código de saída
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try { $buildOut = & npm run build 2>&1 | Out-String } finally { $ErrorActionPreference = $prevEap }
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
  # Robocopy espelha node_modules de produção (validado) para a instalação viva — /MIR espelha de verdade
  & robocopy $installerNodeModules $liveNodeModules /MIR /NFL /NDL /NJH /NP /R:2 /W:1 | Out-Null
  $rc = $LASTEXITCODE
  if ($rc -ge 8) { throw "robocopy node_modules falhou com código $rc" }
  Write-Host "[3/6] Instalação viva node_modules sincronizada (robocopy /MIR código $rc)" -ForegroundColor Green

  # --- Verificação de integridade de node_modules na instalação viva ---
  # Confere existência de TODAS as dependencies + garante que os 5 essenciais nunca passem despercebidos
  Write-Host "  Verificando integridade de node_modules na instalação viva..." -ForegroundColor Cyan
  $prodDeps = (Get-Content (Join-Path $projectRoot "package.json") -Encoding UTF8 | ConvertFrom-Json).dependencies
  if (-not $prodDeps) { Write-Host "ERRO DE INTEGRIDADE: nenhuma dependencies encontrada em package.json" -ForegroundColor Red; exit 1 }
  $essentialPkgs = @("better-sqlite3", "uuid", "iconv-lite", "ini", "systeminformation")
  $allDepsToCheck = @($prodDeps.PSObject.Properties.Name) + $essentialPkgs | Sort-Object -Unique
  $missingDeps = @()
  $verifiedNodeModulesCount = 0
  foreach ($dep in $allDepsToCheck) {
    $depPath = Join-Path $liveNodeModules $dep
    if (-not (Test-Path $depPath)) {
      $missingDeps += $dep
      Write-Host "  ERRO DE INTEGRIDADE: módulo essencial '$dep' não encontrado em $liveNodeModules" -ForegroundColor Red
    } else {
      # Verifica se há ao menos um package.json dentro do módulo (conteúdo não vazio)
      $pkgJson = Join-Path $depPath "package.json"
      if (-not (Test-Path $pkgJson)) {
        $hasFiles = (Get-ChildItem -LiteralPath $depPath -Force -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0
        if (-not $hasFiles) {
          $missingDeps += $dep
          Write-Host "  ERRO DE INTEGRIDADE: módulo essencial '$dep' está vazio em $liveNodeModules" -ForegroundColor Red
        } else {
          Write-Host "  OK: $dep (sem package.json, mas com arquivos)" -ForegroundColor Yellow
          $verifiedNodeModulesCount++
        }
      } else {
        Write-Host "  OK: $dep" -ForegroundColor Green
        $verifiedNodeModulesCount++
      }
    }
  }
  # Garante que os 5 essenciais foram explicitamente confirmados
  foreach ($ess in $essentialPkgs) {
    if ($ess -notin $allDepsToCheck) { continue }
    if ($missingDeps -contains $ess) {
      Write-Host "ERRO DE INTEGRIDADE: pacote essencial '$ess' falhou na verificação" -ForegroundColor Red
    }
  }
  if ($missingDeps.Count -gt 0) {
    Write-Host "ERRO DE INTEGRIDADE: node_modules incompleto na instalação viva — faltando: $($missingDeps -join ', ')" -ForegroundColor Red
    Write-Host "  O deploy foi interrompido para evitar iniciar o serviço com instalação incompleta." -ForegroundColor Red
    Write-Host "  Verifique o log do robocopy acima e rode o deploy novamente." -ForegroundColor Yellow
    exit 1
  }
  Write-Host "  Verificação de integridade de node_modules OK — $verifiedNodeModulesCount pacotes confirmados" -ForegroundColor Green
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
& robocopy $distSrc $distDst /MIR /NFL /NDL /NJH /NP /R:2 /W:1 | Out-Null
$rc = $LASTEXITCODE
if ($rc -ge 8) { throw "robocopy falhou com código $rc" }
Write-Host "[5/6] cópia concluída (robocopy código $rc), verificando integridade..." -ForegroundColor Cyan

# --- Verificação de integridade de dist/ no destino ---
# Nota: robocopy pode retornar código de sucesso mesmo quando arquivos individuais são pulados
# (ex.: arquivo travado). Esta verificação garante que os arquivos-chave chegaram com conteúdo idêntico.
$distIntegrityFiles = @("main.js", "app.module.js", "web\static\index.html")
$distIntegrityFailed = $false
$verifiedDistCount = 0
foreach ($relPath in $distIntegrityFiles) {
  $srcFile = Join-Path $distSrc $relPath
  $dstFile = Join-Path $distDst $relPath
  if (-not (Test-Path $srcFile)) {
    Write-Host "  AVISO: arquivo de origem não encontrado, pulando verificação: $srcFile" -ForegroundColor Yellow
    continue
  }
  if (-not (Test-Path $dstFile)) {
    Write-Host "ERRO DE INTEGRIDADE: arquivo essencial não encontrado no destino após cópia: $relPath" -ForegroundColor Red
    Write-Host "  Esperado em: $dstFile" -ForegroundColor Red
    Write-Host "  Tamanho esperado: $((Get-Item -LiteralPath $srcFile).Length) bytes, encontrado: ausente" -ForegroundColor Red
    $distIntegrityFailed = $true
    continue
  }
  $srcLen = (Get-Item -LiteralPath $srcFile).Length
  $dstLen = (Get-Item -LiteralPath $dstFile).Length
  if ($srcLen -ne $dstLen) {
    Write-Host "ERRO DE INTEGRIDADE: tamanho divergente para $relPath — origem $srcLen bytes, destino $dstLen bytes" -ForegroundColor Red
    $distIntegrityFailed = $true
    continue
  }
  try {
    $srcHash = (Get-FileHash -LiteralPath $srcFile -Algorithm SHA256).Hash
    $dstHash = (Get-FileHash -LiteralPath $dstFile -Algorithm SHA256).Hash
  } catch {
    Write-Host "ERRO DE INTEGRIDADE: falha ao calcular hash de $relPath — $($_.Exception.Message)" -ForegroundColor Red
    $distIntegrityFailed = $true
    continue
  }
  if ($srcHash -ne $dstHash) {
    Write-Host "ERRO DE INTEGRIDADE: hash SHA256 divergente para $relPath" -ForegroundColor Red
    Write-Host "  Origem : $srcHash" -ForegroundColor Red
    Write-Host "  Destino: $dstHash" -ForegroundColor Red
    $distIntegrityFailed = $true
    continue
  }
  Write-Host "  OK: $relPath ($srcLen bytes, SHA256 $srcHash)" -ForegroundColor Green
  $verifiedDistCount++
}
if ($distIntegrityFailed) {
  Write-Host "ERRO DE INTEGRIDADE: verificação de dist\ falhou — deploy interrompido antes de iniciar o serviço." -ForegroundColor Red
  Write-Host "  O robocopy reportou código $rc (sucesso aparente), mas nem todos os arquivos chegaram corretamente." -ForegroundColor Yellow
  Write-Host "  Não foi iniciado o serviço para evitar estado PAUSED (NSSM pausa quando o processo cai repetidamente)." -ForegroundColor Yellow
  exit 1
}
Write-Host "[5/6] cópia OK e integridade verificada (robocopy código $rc) — $verifiedDistCount arquivos confirmados" -ForegroundColor Green

# 5b. Sincroniza binários embarcados (advpls, pgsql) — deploy-local nunca levava bin/,
#     então ferramentas novas (ex.: pg_dump) não chegavam à instalação viva.
Write-Host "[5b/6] Sincronizando binários embarcados (content/app/bin -> instalação viva) ..." -ForegroundColor Cyan
$binSrc = Join-Path $projectRoot "build-installer\content\app\bin"
$binDst = Join-Path $liveAppDir "bin"
if (Test-Path $binSrc) {
  if (-not (Test-Path $binDst)) { New-Item -ItemType Directory -Path $binDst -Force | Out-Null }
  & robocopy $binSrc $binDst /MIR /NFL /NDL /NJH /NP /R:2 /W:1 | Out-Null
  $rcBin = $LASTEXITCODE
  if ($rcBin -ge 8) { throw "robocopy bin falhou com código $rcBin" }
  Write-Host "[5b/6] bin sincronizado (robocopy /MIR código $rcBin)" -ForegroundColor Green
  foreach ($pgMajor in @('15', '16', '17')) {
    $pgDump = Join-Path $binDst "pgsql\$pgMajor\pg_dump.exe"
    if (Test-Path $pgDump) {
      try {
        $pgVer = & $pgDump --version 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "pg_dump embarcado $pgMajor falhou (exit $LASTEXITCODE): $pgVer" }
        Write-Host "  OK: pg_dump embarcado $pgMajor ($($pgVer.Trim()))" -ForegroundColor Green
      } catch {
        Write-Host "  AVISO: pg_dump embarcado $pgMajor não executou: $($_.Exception.Message)" -ForegroundColor Yellow
      }
    } else {
      Write-Host "  AVISO: pgsql\$pgMajor\pg_dump.exe ausente na fonte, pulando verificação." -ForegroundColor Yellow
    }
  }
} else {
  Write-Host "  Aviso: $binSrc não existe, pulando sincronização de binários." -ForegroundColor Yellow
}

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

# 6b. Validar endpoints críticos após deploy
Write-Host "[6b/6] Validando endpoints críticos pós-deploy ..." -ForegroundColor Cyan
$validationPassed = $true

# Testa GET /api/auth/status
Write-Host "  Testando GET /api/auth/status ..." -ForegroundColor DarkGray
try {
  $statusResp = Invoke-WebRequest -Uri 'http://127.0.0.1:1010/api/auth/status' -Method Get -UseBasicParsing -TimeoutSec 10
  if ($statusResp.StatusCode -eq 200) {
    $statusBody = $statusResp.Content | ConvertFrom-Json
    if ($statusBody.ok -eq $true) {
      Write-Host "  OK: GET /api/auth/status — servidor saudável" -ForegroundColor Green
    } else {
      Write-Host "  ERRO: GET /api/auth/status — resposta inesperada (ok != true)" -ForegroundColor Red
      $validationPassed = $false
    }
  } else {
    Write-Host "  ERRO: GET /api/auth/status — status HTTP $($statusResp.StatusCode)" -ForegroundColor Red
    $validationPassed = $false
  }
} catch {
  Write-Host "  ERRO: GET /api/auth/status — falha de conexão: $($_.Exception.Message)" -ForegroundColor Red
  $validationPassed = $false
}

# Testa POST /api/auth/login (com credenciais inválidas - deve retornar 401, não 404)
Write-Host "  Testando POST /api/auth/login (credenciais inválidas - esperado: 401) ..." -ForegroundColor DarkGray
try {
  $loginResp = Invoke-WebRequest -Uri 'http://127.0.0.1:1010/api/auth/login' -Method Post -UseBasicParsing -TimeoutSec 10 -Body @{ username = 'teste'; password = 'wrong' } -ContentType 'application/x-www-form-urlencoded'
  if ($loginResp.StatusCode -eq 401) {
    Write-Host "  OK: POST /api/auth/login — endpoint funciona (401 esperado)" -ForegroundColor Green
  } elseif ($loginResp.StatusCode -eq 200) {
    Write-Host "  ERRO: POST /api/auth/login — retorno 200 inesperado (credenciais inválidas)" -ForegroundColor Red
    $validationPassed = $false
  } else {
    Write-Host "  ERRO: POST /api/auth/login — status HTTP $($loginResp.StatusCode)" -ForegroundColor Red
    $validationPassed = $false
  }
} catch {
  # Se o erro for um WebException com status 401, é OK
  if ($_.Exception.Response -and $_.Exception.Response.StatusCode -eq 401) {
    Write-Host "  OK: POST /api/auth/login — endpoint funciona (401 esperado)" -ForegroundColor Green
  } else {
    Write-Host "  ERRO: POST /api/auth/login — falha de conexão: $($_.Exception.Message)" -ForegroundColor Red
    $validationPassed = $false
  }
}

if (-not $validationPassed) {
  Write-Host "ERRO: validação de endpoints críticos falhou." -ForegroundColor Red
  Write-Host "  O serviço está rodando, mas os endpoints de auth não estão respondendo corretamente." -ForegroundColor Yellow
  Write-Host "  Verifique os logs do PACA e tente novamente." -ForegroundColor Yellow
  exit 1
}

Write-Host "[6b/6] Validação de endpoints críticos OK" -ForegroundColor Green
# Resumo final de integridade — só chega aqui se tudo passou
$totalVerified = 0
if (Get-Variable -Name verifiedDistCount -ErrorAction SilentlyContinue) { $totalVerified += $verifiedDistCount }
if (Get-Variable -Name verifiedNodeModulesCount -ErrorAction SilentlyContinue) { $totalVerified += $verifiedNodeModulesCount }
Write-Host "Verificação de integridade: OK — $totalVerified arquivos-chave confirmados." -ForegroundColor Green
Write-Host "== deploy-local concluído: PACA RUNNING ==" -ForegroundColor Green
Write-Host "Teste em: http://127.0.0.1:1010/?v=$(Get-Date -Format 'HHmmss')  (Ctrl+F5 para hard refresh)" -ForegroundColor Cyan
