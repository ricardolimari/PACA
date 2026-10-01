#Requires -RunAsAdministrator
<#
  Registra a tarefa agendada "PACA-Deploy" — permite disparar um deploy real
  (deploy-local.ps1, que precisa de admin) a partir de um processo SEM
  privilégio de administrador (ex.: um agente de IA rodando como usuário
  comum), via `schtasks /run /tn "PACA-Deploy"`.

  Por que isso existe: nem o Claude Code nem o Hermes/OpenCode rodam com
  privilégio de administrador por padrão nesta máquina. deploy-local.ps1
  precisa de admin (para parar/iniciar o serviço PACA via NSSM e copiar
  arquivos em C:\Program Files). Sem essa tarefa, um agente sem admin só
  consegue editar o código-fonte e rodar `npm run build` — nunca consegue
  implantar de verdade, e a alteração nunca chega na instalação real.

  Rode este script UMA VEZ, como Administrador:
    powershell -ExecutionPolicy Bypass -File setup-deploy-task.ps1

  Depois disso, qualquer processo (com ou sem privilégio) pode disparar:
    schtasks /run /tn "PACA-Deploy"
  E checar o resultado com:
    schtasks /query /tn "PACA-Deploy" /v /fo LIST
  ("Last Result" = 0 significa sucesso; different de 0 é falha — o log
  completo do deploy-local.ps1 em si vai para a saída normal do processo,
  não fica visível no schtasks, então depois de rodar confira também
  `sc.exe query PACA` = RUNNING como confirmação real.)

  Se em algum momento `schtasks /run /tn "PACA-Deploy"` voltar a falhar
  com "ERRO: O sistema não pode encontrar o arquivo especificado" (ou
  Get-ScheduledTask não achar a tarefa), é sinal de que ela foi removida
  de novo (atualização do Windows, limpeza manual, reinstalação) — rode
  este script de novo como Administrador para recriar.

  Se em vez disso falhar com "ERRO: Acesso negado" numa sessão SEM
  elevação, é a permissão da tarefa que está faltando (ela por padrão só
  deixa Administradores/SYSTEM disparar) — rode este script de novo como
  Administrador; ele já concede a permissão certa a "Authenticated Users"
  automaticamente (idempotente, pode rodar quantas vezes precisar).
#>
$ErrorActionPreference = 'Stop'

$taskName = 'PACA-Deploy'
$scriptPath = Join-Path $PSScriptRoot 'deploy-local.ps1'

if (-not (Test-Path $scriptPath)) {
  Write-Error "deploy-local.ps1 não encontrado em: $scriptPath"
  exit 1
}

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`""

# SYSTEM já é a mesma identidade com que o serviço PACA roda (LocalSystem) —
# tem exatamente o privilégio necessário para parar/iniciar o serviço e
# escrever em C:\Program Files\PACA, sem precisar guardar senha de ninguém.
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 15) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null

# Por padrão, uma tarefa criada por um Administrador só pode ser consultada/
# disparada por Administradores (ou SYSTEM) — uma sessão SEM elevação (o
# caso normal do Claude Code e do Hermes/OpenCode) toma "Acesso negado" até
# em `schtasks /query`, mesmo sendo a conta do dono um administrador (o token
# não-elevado não carrega a associação ao grupo Administradores por causa do
# UAC). Sem isso, a tarefa existe mas não serve pro propósito dela.
# Concede leitura+execução a "Authenticated Users" (qualquer sessão de
# usuário autenticado na máquina, elevada ou não) via o descritor de
# segurança nativo do Task Scheduler (API COM — não há cmdlet pra isso).
$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$folder = $service.GetFolder('\')
$registeredTask = $folder.GetTask($taskName)
$sd = $registeredTask.GetSecurityDescriptor(0xF)
if ($sd -notmatch '\(A;;GRGX;;;AU\)') {
  # A ACE nova tem que entrar DEPOIS das flags do DACL (ex.: "D:AI", "D:PAI")
  # e ANTES da primeira ACE existente — inserir antes das flags invalida a
  # estrutura inteira do descritor (erro 0x80070538).
  $sd = $sd -replace '^(.*?D:(?:P|AR|AI)*)', ('$1(A;;GRGX;;;AU)')
  $registeredTask.SetSecurityDescriptor($sd, 0) | Out-Null
  Write-Host "Permissão de execução concedida a 'Authenticated Users' (sessões sem admin agora conseguem disparar)." -ForegroundColor Green
} else {
  Write-Host "Permissão de execução para 'Authenticated Users' já estava concedida." -ForegroundColor DarkGray
}

Write-Host "Tarefa '$taskName' registrada com sucesso." -ForegroundColor Green
Write-Host "Teste agora (não precisa ser admin):" -ForegroundColor Cyan
Write-Host "  schtasks /run /tn `"$taskName`""
Write-Host "  (aguarde ~30-90s, depois) schtasks /query /tn `"$taskName`" /v /fo LIST"
Write-Host "  (confirme) sc.exe query PACA"
