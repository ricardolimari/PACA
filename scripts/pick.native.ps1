param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('folder', 'file')]
  [string]$Mode,
  [string]$StartPath = '',
  [string]$OutFile = '',
  [switch]$Child,
  [switch]$Multi
)

$ErrorActionPreference = 'Stop'

$diagLog = Join-Path $env:ProgramData 'PACA\logs\picker.log'

function Write-Diag($msg) {
  try {
    $dir = Split-Path -Parent $diagLog
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    [System.IO.File]::AppendAllText($diagLog, "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff')] $msg`r`n", [System.Text.Encoding]::UTF8)
  } catch { }
}

Write-Diag "Script iniciado: Mode=$Mode Child=$Child Session=$([System.Diagnostics.Process]::GetCurrentProcess().SessionId) User=$(whoami)"

Add-Type -AssemblyName System.Windows.Forms | Out-Null

$WtsSource = @"
using System;
using System.Runtime.InteropServices;

public static class Wts {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WTSGetActiveConsoleSessionId();

  [DllImport("wtsapi32.dll", SetLastError = true)]
  public static extern bool WTSQueryUserToken(uint sessionId, out IntPtr phToken);

  [DllImport("wtsapi32.dll", SetLastError = true)]
  public static extern bool WTSEnumerateSessions(IntPtr hServer, int Reserved, int Version, out IntPtr ppSessionInfo, out int pCount);

  [DllImport("wtsapi32.dll", SetLastError = true)]
  public static extern void WTSFreeMemory(IntPtr pMemory);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool DuplicateTokenEx(IntPtr hExistingToken, uint dwDesiredAccess, IntPtr lpTokenAttributes, int ImpersonationLevel, int TokenType, out IntPtr phNewToken);

  [DllImport("userenv.dll", SetLastError = true)]
  public static extern bool CreateEnvironmentBlock(out IntPtr lpEnvironment, IntPtr hToken, bool bInherit);

  [DllImport("userenv.dll", SetLastError = true)]
  public static extern bool DestroyEnvironmentBlock(IntPtr lpEnvironment);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcessAsUser(IntPtr hToken, string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct WTS_SESSION_INFO {
    public uint SessionId;
    public IntPtr pWinStationName;
    public int State;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }
}
"@

function Show-Dialog {
  $script:result = ''
  if ($Mode -eq 'file') {
    $dlg = New-Object System.Windows.Forms.OpenFileDialog
    $dlg.Title = 'PACA - Selecionar arquivo(s)'
    $dlg.Filter = 'Todos os arquivos (*.*)|*.*'
    if ($Multi) {
      $dlg.Multiselect = $true
    }
    if ($StartPath -and (Test-Path -LiteralPath $StartPath -PathType Container)) {
      $dlg.InitialDirectory = $StartPath
    }
    if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
      if ($Multi) {
        $script:result = $dlg.FileNames -join '|'
      } else {
        $script:result = $dlg.FileName
      }
    }
  } else {
    try {
      $dlg = New-Object System.Windows.Forms.OpenFileDialog
      $dlg.Title = 'PACA - Selecionar pasta'
      $dlg.ValidateNames = $false
      $dlg.CheckFileExists = $false
      $dlg.CheckPathExists = $true
      $dlg.FileName = 'Selecione esta pasta'
      if ($StartPath -and (Test-Path -LiteralPath $StartPath -PathType Container)) {
        $dlg.InitialDirectory = $StartPath
      }
      if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        $folder = [System.IO.Path]::GetDirectoryName($dlg.FileName)
        if ($folder -and [System.IO.Directory]::Exists($folder)) {
          $script:result = $folder
        }
      }
    } catch {
      $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
      $dlg.Description = 'PACA - Selecionar pasta'
      if ($StartPath -and (Test-Path -LiteralPath $StartPath -PathType Container)) {
        $dlg.SelectedPath = $StartPath
      }
      if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        $script:result = $dlg.SelectedPath
      }
    }
  }
}

$sessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
$isServiceSession = ($sessionId -eq 0)

if (-not $Child -and -not $isServiceSession) {
  # Sessão interativa (console/RDP do usuário): spawna um filho escondido
  # que mostra o diálogo e escreve o resultado (o pai precisa sair rápido
  # por causa do timeout do serviço).
  $pwsh = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $scriptPath = $MyInvocation.MyCommand.Path
  $cmdLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $scriptPath + '" -Child -Mode ' + $Mode
  if ($OutFile) { $cmdLine += ' -OutFile "' + $OutFile + '"' }
  if ($StartPath) { $cmdLine += ' -StartPath "' + $StartPath + '"' }
  Start-Process -FilePath $pwsh -ArgumentList $cmdLine -WindowStyle Hidden | Out-Null
  exit 0
}

if (-not $Child -and $isServiceSession) {
  # ---- Serviço (sessão 0): spawna filho na sessão interativa do usuário ----
  try {
    Write-Diag "Ramo WTS iniciado"
    Add-Type -TypeDefinition $WtsSource
    $targetSession = [Wts]::WTSGetActiveConsoleSessionId()
    Write-Diag "Console session id: $targetSession"
    if ($targetSession -eq 0 -or $targetSession -eq 0xFFFFFFFF) {
    # Sem console físico ativo (ex.: acesso por RDP): procura a sessão ativa
    # que tenha usuário logado (prefere Active, aceita Connected).
    $target = 0
    $ptr = [IntPtr]::Zero
    $count = 0
    if ([Wts]::WTSEnumerateSessions([IntPtr]::Zero, 0, 1, [ref]$ptr, [ref]$count)) {
      $size = [System.Runtime.InteropServices.Marshal]::SizeOf([Wts+WTS_SESSION_INFO]::new())
      for ($i = 0; $i -lt $count; $i++) {
        $offset = [IntPtr]::new($ptr.ToInt64() + ($i * $size))
        $s = [System.Runtime.InteropServices.Marshal]::PtrToStructure($offset, [Wts+WTS_SESSION_INFO]::new().GetType())
        # WTSActive=0, WTSConnected=1
        if ($s.State -le 1 -and $s.SessionId -gt 0) {
          $token = [IntPtr]::Zero
          if ([Wts]::WTSQueryUserToken($s.SessionId, [ref]$token)) {
            [Wts]::CloseHandle($token) | Out-Null
            $target = $s.SessionId
            break
          }
        }
      }
      [Wts]::WTSFreeMemory($ptr) | Out-Null
    }
    if ($target -eq 0) { Write-Diag "Nenhuma sessao interativa encontrada"; exit 3 }
    $targetSession = $target
    Write-Diag "Sessao alvo via enumerate: $targetSession"
  }

  $token = [IntPtr]::Zero
  if (-not [Wts]::WTSQueryUserToken($targetSession, [ref]$token)) {
    Write-Diag "WTSQueryUserToken falhou. Erro=$([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())"
    exit 4
  }

  $dup = [IntPtr]::Zero
  if (-not [Wts]::DuplicateTokenEx($token, 0x1FFFFF, [IntPtr]::Zero, 2, 1, [ref]$dup)) {
    Write-Diag "DuplicateTokenEx falhou. Erro=$([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())"
    exit 5
  }

  $envBlock = [IntPtr]::Zero
  $hasEnv = [Wts]::CreateEnvironmentBlock([ref]$envBlock, $dup, $false)

  $psi = New-Object Wts+STARTUPINFO
  $psi.cb = [System.Runtime.InteropServices.Marshal]::SizeOf($psi)
  $psi.lpDesktop = 'winsta0\default'

  $pwsh = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $scriptPath = $MyInvocation.MyCommand.Path
  $cmdLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $scriptPath + '" -Child -Mode ' + $Mode
  if ($OutFile) { $cmdLine += ' -OutFile "' + $OutFile + '"' }
  if ($StartPath) { $cmdLine += ' -StartPath "' + $StartPath + '"' }

  $pi = New-Object Wts+PROCESS_INFORMATION
  # 0x08000400 = CREATE_NO_WINDOW (sem janela de terminal) | CREATE_UNICODE_ENVIRONMENT
  $created = [Wts]::CreateProcessAsUser($dup, $pwsh, $cmdLine, [IntPtr]::Zero, [IntPtr]::Zero, $false, 0x08000400, $envBlock, $env:WINDIR, [ref]$psi, [ref]$pi)
  $lastErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()

  [Wts]::CloseHandle($token) | Out-Null
  [Wts]::CloseHandle($dup) | Out-Null
  if ($hasEnv) { [Wts]::DestroyEnvironmentBlock($envBlock) | Out-Null }

  if (-not $created) {
    Write-Diag "CreateProcessAsUser falhou. Erro=$lastErr CmdLine=$cmdLine"
    exit 6
  }
  Write-Diag "Processo criado com sucesso. PID=$($pi.dwProcessId)"
  exit 0
  } catch {
    Write-Diag "EXCECAO no ramo WTS: $($_.Exception.ToString())"
    exit 1
  }
}

# ---- Processo filho: roda na sessão do usuário e mostra o diálogo ----
Show-Dialog
if ($OutFile) {
  [System.IO.File]::WriteAllText($OutFile, $script:result, [System.Text.Encoding]::UTF8)
}
exit 0