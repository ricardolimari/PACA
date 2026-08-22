<#>
.SYNOPSIS
    Corrige encoding do PACA instalado - remove todos caracteres duplamente codificados (mojibake)
.DESCRIPTION
    Deve ser executado COMO ADMINISTRADOR (botao direito -> Executar como administrador)
    Para o servico PACA, corrige o index.html, e reinicia o servico.
#>

Write-Host "=== PACA Encoding Fix - Instalado ===" -ForegroundColor Cyan
Write-Host "Requer execucao como Administrador" -ForegroundColor Yellow

$indexPath = 'C:\Program Files\PACA\app\dist\web\static\index.html'

if (-not (Test-Path $indexPath)) {
    Write-Host "ERRO: Arquivo nao encontrado: $indexPath" -ForegroundColor Red
    Read-Host "Pressione Enter para sair"
    exit 1
}

# Funcoes de substituicao de bytes
function Replace-Bytes {
    param([byte[]]$data, [byte[]]$old, [byte[]]$new)
    $idx = IndexOf-Bytes $data $old 0
    while ($idx -ne -1) {
        if ($idx -eq 0) { $part1 = @() } else { $part1 = $data[0..($idx-1)] }
        if ($idx + $old.Length -ge $data.Length) { $part2 = @() } else { $part2 = $data[($idx + $old.Length)..($data.Length - 1)] }
        $data = $part1 + $new + $part2
        $idx = IndexOf-Bytes $data $old ($idx + $new.Length)
    }
    return $data
}

function IndexOf-Bytes {
    param([byte[]]$haystack, [byte[]]$needle, [int]$start = 0)
    for ($i = $start; $i -le $haystack.Length - $needle.Length; $i++) {
        $match = $true
        for ($j = 0; $j -lt $needle.Length; $j++) {
            if ($haystack[$i + $j] -ne $needle[$j]) { $match = $false; break }
        }
        if ($match) { return $i }
    }
    return -1
}

# 1. Para o servico
Write-Host "Parando servico PACA..." -ForegroundColor Yellow
$svc = Get-Service -Name PACA -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -ne 'Stopped') {
    sc.exe stop PACA | Out-Null
    $timeout = 30
    while ($timeout -gt 0 -and (Get-Service -Name PACA -ErrorAction SilentlyContinue).Status -ne 'Stopped') {
        Start-Sleep 1
        $timeout--
    }
}
# Forca matar processos node do PACA
Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*PACA*' } | Stop-Process -Force -ErrorAction SilentlyContinue
Write-Host "Servico parado" -ForegroundColor Green

# 2. Corrige encoding
Write-Host "Corrigindo encoding em $indexPath..." -ForegroundColor Yellow
$content = [IO.File]::ReadAllBytes($indexPath)

$patterns = @(
    # 1. Elipse tripla: … = e2 80 a6 -> double-encoded: c3a2 e282ac c2a6
    @(0xC3,0xA2,0xE2,0x82,0xAC,0xC2,0xA6), @(0xE2,0x80,0xA6)
    
    # 2. Em dash + aspas esquerda: —" = e2 80 94 e2 80 9c -> double-encoded: c3a2 e282ac e2809c
    @(0xC3,0xA2,0xE2,0x82,0xAC,0xE2,0x80,0x9C), @(0xE2,0x80,0x94,0xE2,0x80,0x9C)
    
    # 3. Em dash standalone: — = e2 80 94 -> double-encoded: c3a2 e282ac (partial)
    @(0xC3,0xA2,0xE2,0x82,0xAC), @(0xE2,0x80,0x94)
    
    # 4. Caracteres latinos duplamente codificados (UTF-8 lido como Win-1252 e re-encodado)
    @(0xC3,0x83,0xC2,0xA7), @(0xC3,0xA7)   # ç
    @(0xC3,0x83,0xC2,0xA3), @(0xC3,0xA3)   # ã
    @(0xC3,0x83,0xC2,0xA1), @(0xC3,0xA1)   # á
    @(0xC3,0x83,0xC2,0xA9), @(0xC3,0xA9)   # é
    @(0xC3,0x83,0xC2,0xAD), @(0xC3,0xAD)   # í
    @(0xC3,0x83,0xC2,0xB3), @(0xC3,0xB3)   # ó
    @(0xC3,0x83,0xC2,0xBA), @(0xC3,0xBA)   # ú
    @(0xC3,0x83,0xC2,0xB5), @(0xC3,0xB5)   # õ
    @(0xC3,0x83,0xC2,0xAA), @(0xC3,0xAA)   # ê
    @(0xC3,0x83,0xC2,0xA0), @(0xC3,0xA0)   # à
    @(0xC3,0x83,0xC2,0xB4), @(0xC3,0xB4)   # ô
    @(0xC3,0x83,0xC2,0xBC), @(0xC3,0xBC)   # ü
)

$totalFixed = 0
for ($i = 0; $i -lt $patterns.Count; $i += 2) {
    $old = [byte[]]$patterns[$i]
    $new = [byte[]]$patterns[$i+1]
    $beforeLen = $content.Length
    $content = Replace-Bytes $content $old $new
    $fixed = ($beforeLen - $content.Length) / ($old.Length - $new.Length)
    if ($fixed -gt 0) {
        Write-Host "  Corrigido: $fixed ocorrencias de $([System.BitConverter]::ToString($old))" -ForegroundColor Cyan
        $totalFixed += $fixed
    }
}

[IO.File]::WriteAllBytes($indexPath, $content)
Write-Host "Total de correcoes aplicadas: $totalFixed" -ForegroundColor Green

# 3. Verificacao
Write-Host "`nVerificando..." -ForegroundColor Yellow
$verify = [IO.File]::ReadAllBytes($indexPath)
$checkPatterns = @(
    @(0xC3,0x83,0xC2,0xB5), 'Ao'
    @(0xC3,0x83,0xC2,0xA7), 'Ac'
    @(0xC3,0x83,0xC2,0xA3), 'Aa'
    @(0xC3,0x83,0xC2,0xA1), 'Aa'
    @(0xC3,0x83,0xC2,0xA9), 'Ae'
    @(0xC3,0x83,0xC2,0xAD), 'Ai'
    @(0xC3,0x83,0xC2,0xB3), 'Ao'
    @(0xC3,0x83,0xC2,0xBA), 'Au'
    @(0xC3,0x83,0xC2,0xAA), 'Ae'
    @(0xC3,0x83,0xC2,0xA0), 'Aa'
    @(0xC3,0x83,0xC2,0xB4), 'Ao'
    @(0xC3,0x83,0xC2,0xBC), 'Au'
    @(0xC3,0xA2,0xE2,0x82,0xAC), 'ae'
    @(0xC3,0xA2,0xE2,0x82,0xAC,0xC2,0xA6), 'elipse-double'
    @(0xC3,0xA2,0xE2,0x82,0xAC,0xE2,0x80,0x9C), 'em-dash-quote-double'
)
$remaining = 0
foreach ($p in $checkPatterns) {
    $pattern = [byte[]]$p[0]
    $desc = $p[1]
    $count = 0
    for ($j = 0; $j -le $verify.Length - $pattern.Length; $j++) {
        $match = $true
        for ($k = 0; $k -lt $pattern.Length; $k++) {
            if ($verify[$j + $k] -ne $pattern[$k]) { $match = $false; break }
        }
        if ($match) { $count++ }
    }
    if ($count -gt 0) {
        Write-Host "  ATENCAO: $desc ainda presente: ${count}x" -ForegroundColor Red
        $remaining += $count
    } else {
        Write-Host "  OK: $desc nao encontrado" -ForegroundColor Green
    }
}

# 4. Reinicia servico
if ($remaining -eq 0) {
    Write-Host "`nOK: TODOS os caracteres duplamente codificados corrigidos!" -ForegroundColor Green
} else {
    Write-Host "`nAVISO: $remaining padroes ainda permanecem" -ForegroundColor Yellow
}

Write-Host "Iniciando servico PACA..." -ForegroundColor Yellow
sc.exe start PACA | Out-Null
Start-Sleep 3
$svc = Get-Service -Name PACA -ErrorAction SilentlyContinue
Write-Host "Status PACA: $($svc.Status)" -ForegroundColor Cyan

Write-Host "`n=== CONCLUIDO ===" -ForegroundColor Cyan
Write-Host "Agora abra o navegador, limpe o cache (Ctrl+Shift+Delete) e recarregue (Ctrl+F5)" -ForegroundColor Yellow
Read-Host "Pressione Enter para sair"