<#
  verify-and-deploy.ps1 — roda toda a verificação mecânica do Definition of
  Done do AGENTS.md e, só se tudo passar, implanta de verdade via a tarefa
  agendada "PACA-Deploy" (não precisa admin — ver setup-deploy-task.ps1).

  Existe pra isso NÃO precisar de uma IA (Claude, opencode, Hermes, o que
  for) gastando tokens só pra rodar comandos determinísticos. Qualquer
  ferramenta — ou você mesmo — pode rodar isso como último passo depois de
  uma edição em C:\IA\PACA:

    powershell -ExecutionPolicy Bypass -File verify-and-deploy.ps1

  Ordem (para no primeiro erro, nunca implanta código quebrado):
    1. npm run check:web-ui  (guardrail de index.html)
    2. npm test               (regressão)
    3. npm run build          (compila + roda o guardrail de novo via prebuild)
    4. git diff --stat        (só informativo, não bloqueia)
    5. schtasks /run /tn "PACA-Deploy"  + espera terminar
    6. sc.exe query PACA == RUNNING

  Saída: "RESULTADO FINAL: OK" ou "RESULTADO FINAL: FALHOU" — fácil de
  qualquer agente (ou humano) ler sem precisar interpretar nada.
#>
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { chcp 65001 | Out-Null } catch {}
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Step($n, $total, $title) {
  Write-Host "`n[$n/$total] $title" -ForegroundColor Cyan
}
function Fail($msg) {
  Write-Host "`nRESULTADO FINAL: FALHOU — $msg" -ForegroundColor Red
  exit 1
}

$TOTAL = 6

Step 1 $TOTAL "npm run check:web-ui"
& npm run check:web-ui
if ($LASTEXITCODE -ne 0) { Fail "check-web-ui reprovou — corrija antes de continuar (NÃO implantado)." }

Step 2 $TOTAL "npm test"
& npm test
if ($LASTEXITCODE -ne 0) { Fail "npm test reprovou — corrija antes de continuar (NÃO implantado)." }

Step 3 $TOTAL "npm run build"
& npm run build
if ($LASTEXITCODE -ne 0) { Fail "npm run build falhou (NÃO implantado)." }

Step 4 $TOTAL "git diff --stat (informativo)"
& git diff --stat
& git status --short

Step 5 $TOTAL "Deploy real via tarefa agendada PACA-Deploy"
$runOut = & schtasks /run /tn "PACA-Deploy" 2>&1
Write-Host $runOut
if ($LASTEXITCODE -ne 0) {
  Fail "schtasks /run falhou — a tarefa 'PACA-Deploy' existe? Rode setup-deploy-task.ps1 como Administrador se sumiu."
}
$deadline = (Get-Date).AddSeconds(120)
do {
  Start-Sleep -Seconds 5
  $info = schtasks /query /tn "PACA-Deploy" /v /fo LIST
  $status = ($info | Select-String "^Status:").ToString()
} while ($status -match "Em execução" -and (Get-Date) -lt $deadline)
$resultLine = ($info | Select-String "^Último resultado:").ToString()
Write-Host $status
Write-Host $resultLine
if ($resultLine -notmatch ':\s*0\s*$') {
  Fail "deploy-local.ps1 (via tarefa agendada) não terminou com sucesso — veja 'Último resultado' acima."
}

Step 6 $TOTAL "Confirmando sc.exe query PACA"
$svcLines = & sc.exe query PACA
$svcText = $svcLines -join "`n"
Write-Host $svcText
if ($svcText -notmatch 'RUNNING') {
  Fail "Serviço PACA não está RUNNING após o deploy."
}

Write-Host "`nRESULTADO FINAL: OK — guardrail, testes, build e deploy passaram; PACA RUNNING." -ForegroundColor Green
exit 0
