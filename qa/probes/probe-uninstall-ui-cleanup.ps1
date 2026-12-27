# Exercise the UI driver's actual finally block with a real Windows file lock.
# The source override permits a failure control; all files stay in the temp root.
param([string]$Driver = (Join-Path $PSScriptRoot 'probe-installer-uninstall-ui.ps1'))
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System.IO;
using System.Threading;
public static class UninstallCleanupLock {
  public static Timer ReleaseAfter(Stream stream, int milliseconds) {
    return new Timer(state => ((Stream)state).Dispose(), stream, milliseconds, Timeout.Infinite);
  }
}
'@
$source = Get-Content -LiteralPath $Driver -Raw
$cleanup = [regex]::Match($source, '(?ms)^\} finally \{(?<body>.*)\}\s*\z').Groups['body'].Value
if (-not $cleanup) { throw 'UI driver cleanup block not found' }
$cleanupBlock = [scriptblock]::Create($cleanup)
$root = Join-Path $env:LOCALAPPDATA ('Temp\opencode\uninstall-ui-cleanup-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root -Force | Out-Null
$passed = 0
$failed = 0
try {
  foreach ($permanent in @($false, $true)) {
    $runner = Join-Path $root ($(if ($permanent) { 'permanent.exe' } else { 'transient.exe' }))
    [IO.File]::WriteAllText($runner, 'controlled private runner')
    $handle = [IO.File]::Open($runner, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $timer = $null
    $process = [pscustomobject]@{ HasExited = $true; Disposed = $false }
    $process | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { } -Force
    $process | Add-Member -MemberType ScriptMethod -Name Dispose -Value { $this.Disposed = $true } -Force
    if (-not $permanent) {
      # Thread-pool disposal releases a real no-delete-share handle while the
      # extracted production cleanup keeps trying; no mocked Remove-Item is used.
      $timer = [UninstallCleanupLock]::ReleaseAfter($handle, 150)
    }
    $started = [DateTime]::UtcNow
    $failure = $null
    try { . $cleanupBlock } catch { $failure = $_ }
    finally { if ($timer) { $timer.Dispose() }; $handle.Dispose() }
    $elapsed = ([DateTime]::UtcNow - $started).TotalMilliseconds
    try {
      if ($permanent) {
        if (-not $failure -or -not (Test-Path -LiteralPath $runner) -or -not $process.Disposed -or $elapsed -lt 4500 -or $elapsed -gt 8000) {
          throw "Persistent lock must fail visibly after bounded cleanup; elapsed=$elapsed error=$failure"
        }
        Write-Output 'PASS UI runner persistent file lock remains a bounded visible failure'
      } else {
        if ($failure -or (Test-Path -LiteralPath $runner) -or -not $process.Disposed) {
          throw "Transient lock must clear before cleanup succeeds; elapsed=$elapsed error=$failure"
        }
        Write-Output 'PASS UI runner transient file lock is joined and removed'
      }
      $passed++
    } catch { $failed++; Write-Output "FAIL $($_.Exception.Message)" }
  }
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
Write-Output "uninstall UI cleanup: $passed passed, $failed failed"
if ($failed) { exit 1 }
