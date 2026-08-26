#Requires -RunAsAdministrator
# Sincroniza o build local (C:\IA\PACA\dist) para o instalado (C:\Program Files\PACA\app\dist)
# e reinicia o serviço PACA. Rode como Administrador.
$ErrorActionPreference = "Stop"
$src = "C:\IA\PACA\dist"
$dst = "C:\Program Files\PACA\app\dist"
if (-not (Test-Path $src)) { Write-Error "Origem não encontrada: $src"; exit 1 }
if (-not (Test-Path $dst)) { Write-Error "Destino não encontrado: $dst - PACA não está instalado aqui"; exit 1 }
Write-Host "Parando serviço PACA para atualizar arquivos..." -ForegroundColor Cyan
try { Stop-Service -Name "PACA" -Force -ErrorAction Stop; Start-Sleep -Seconds 3 } catch { Write-Warning "Não foi possível parar o serviço: $_" }
Write-Host "Copiando $src -> $dst ..." -ForegroundColor Cyan
robocopy $src $dst /E /NFL /NDL /NJH /NP /R:2 /W:1
if ($LASTEXITCODE -ge 8) { Write-Error "robocopy falhou com código $LASTEXITCODE"; exit $LASTEXITCODE }
Write-Host "Reiniciando serviço PACA..." -ForegroundColor Cyan
try { Start-Service -Name "PACA" -ErrorAction Stop; Write-Host "Serviço PACA reiniciado." -ForegroundColor Green } catch { try { Restart-Service -Name "PACA" -Force -ErrorAction Stop; Write-Host "Serviço PACA reiniciado." -ForegroundColor Green } catch { Write-Warning "Não foi possível reiniciar o serviço automaticamente: $_ . Reinicie manualmente via services.msc" } }
Write-Host "Concluído. Abra http://127.0.0.1:1010 e faça Ctrl+F5 (hard refresh) para ver as mudanças." -ForegroundColor Green
