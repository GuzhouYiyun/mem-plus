# Drive only the supplied isolated NSIS window through Win32 messages. No mouse,
# keyboard, real OpenCode command or global desktop navigation is used.
param(
  [Parameter(Mandatory)][string]$Uninstaller,
  [Parameter(Mandatory)][string]$Target,
  [Parameter(Mandatory)][string]$StateRoot,
  [Parameter(Mandatory)][string]$Report,
  [switch]$Purge,
  [string]$ScreenshotDir,
  [string]$Setup
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class UninstallWindow {
  public delegate bool EnumProc(IntPtr handle, IntPtr argument);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr argument);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr argument);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr handle, out uint process);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr handle, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr handle, StringBuilder text, int size);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr handle, IntPtr dc, uint flags);
  public struct Rect { public int Left,Top,Right,Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr handle, out Rect rect);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr parent, int id);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr handle, uint message, IntPtr word, IntPtr data);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr handle, uint message, IntPtr word, IntPtr data);
  public static IntPtr Main(uint process) {
    IntPtr found=IntPtr.Zero;
    EnumWindows((h,a)=>{ uint owner; GetWindowThreadProcessId(h,out owner); if(owner==process && IsWindowVisible(h)){found=h;return false;} return true; },IntPtr.Zero);
    return found;
  }
  public static List<IntPtr> Windows(uint process) {
    var list=new List<IntPtr>();
    EnumWindows((h,a)=>{ uint owner; GetWindowThreadProcessId(h,out owner); if(owner==process && IsWindowVisible(h)) list.Add(h); return true; },IntPtr.Zero);
    return list;
  }
  public static string Text(IntPtr handle) { var text=new StringBuilder(4096); GetWindowText(handle,text,text.Capacity); return text.ToString(); }
  public static List<IntPtr> Children(IntPtr parent) { var list=new List<IntPtr>(); EnumChildWindows(parent,(h,a)=>{list.Add(h);return true;},IntPtr.Zero);return list; }
}
'@
function Save-WizardImage([IntPtr]$handle, [string]$stage) {
  if (!$ScreenshotDir) { return }
  Add-Type -AssemblyName System.Drawing
  $bounds = [UninstallWindow+Rect]::new()
  # PrintWindow renders physical pixels. Avoid virtualized GetWindowRect bounds.
  $previous = [UninstallWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
  try {
    if (![UninstallWindow]::GetWindowRect($handle,[ref]$bounds)) { throw 'Missing wizard bounds' }
  } finally { [UninstallWindow]::SetThreadDpiAwarenessContext($previous) | Out-Null }
  $bitmap = [Drawing.Bitmap]::new(($bounds.Right-$bounds.Left),($bounds.Bottom-$bounds.Top))
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $dc = $graphics.GetHdc()
  $ok = [UninstallWindow]::PrintWindow($handle,$dc,2)
  $graphics.ReleaseHdc($dc)
  $graphics.Dispose()
  if ($ok) { $bitmap.Save((Join-Path $ScreenshotDir "$stage.png"),[Drawing.Imaging.ImageFormat]::Png) }
  $bitmap.Dispose()
}
if ($Setup) {
  # Called only from smoke.ps1 after service isolation and registry backup.
  if ($Target -ne (Join-Path (Split-Path $Report -Parent) 'inst') -or
      $Target -notlike "$env:LOCALAPPDATA\Temp\opencode\smoke*\inst") { throw 'Expected smoke fixture' }
  $process = Start-Process -FilePath $Setup -ArgumentList "/D=$Target" -PassThru
  function Wait-WizardControl([string]$pattern) {
    $until = [DateTime]::UtcNow.AddMinutes(3)
    while ([DateTime]::UtcNow -lt $until -and !$process.HasExited) {
      $parent = [UninstallWindow]::Main($process.Id)
      if ($parent -ne [IntPtr]::Zero) {
        foreach ($child in [UninstallWindow]::Children($parent)) {
          if ([UninstallWindow]::IsWindowVisible($child) -and [UninstallWindow]::Text($child) -match $pattern) { return $child }
        }
      }
      Start-Sleep -Milliseconds 80
    }
    throw "Missing wizard control $pattern"
  }
  function Invoke-WizardButton([int]$id) {
    [UninstallWindow]::PostMessage($window,0x0111,[IntPtr]$id,[UninstallWindow]::GetDlgItem($window,$id)) | Out-Null
  }
  try {
    $folder = Wait-WizardControl '^更改安装位置'
    $window = [UninstallWindow]::Main($process.Id)
    $restart = Wait-WizardControl '^完成后自动重启'
    if ([UninstallWindow]::SendMessage($restart,0xf0,0,0).ToInt32() -ne 1) { throw 'Restart not selected' }
    Save-WizardImage $window 'setup'
    foreach ($box in $restart,$folder) { [UninstallWindow]::SendMessage($box,0xf5,0,0) | Out-Null }
    Invoke-WizardButton 1
    $null = Wait-WizardControl '此处只更改插件位置'
    Save-WizardImage $window 'directory'
    Invoke-WizardButton 3
    $folder = Wait-WizardControl '^更改安装位置'
    $restart = Wait-WizardControl '^完成后自动重启'
    if ([UninstallWindow]::SendMessage($restart,0xf0,0,0).ToInt32() -ne 0) { throw 'Restart choice lost' }
    [UninstallWindow]::SendMessage($folder,0xf5,0,0) | Out-Null
    Invoke-WizardButton 1
    $null = Wait-WizardControl '已选择稍后重启'
    Save-WizardImage $window 'setup-finish'
    Invoke-WizardButton 1
    if (!$process.WaitForExit(10000) -or $process.ExitCode -ne 0) { throw 'Setup failed' }
  } finally {
    if (!$process.HasExited) { $process.Kill(); $process.WaitForExit() }
    $process.Dispose()
  }
  return
}
# NSIS requires _?= as the final, unquoted argument, including when its value has
# spaces. Quoting the entire switch makes it relaunch from TEMP; the original
# process exits and a driver targeting that PID can never find the wizard.
# Run a private copy, just as the normal NSIS bootstrap does. Running the original
# with _?= would itself lock Uninstall.exe and hide the final self-removal path.
$runner = Join-Path (Split-Path $Report -Parent) ('ui-uninstall-' + [guid]::NewGuid().ToString('N') + '.exe')
Copy-Item -LiteralPath $Uninstaller -Destination $runner
$process = Start-Process -FilePath $runner -ArgumentList ('_?=' + $Target) -PassThru
# Full installed dependency trees contain tens of thousands of files; the actual
# wizard can take much longer than the small isolated fixtures to finish removal.
$deadline = [DateTime]::UtcNow.AddMinutes(3)
$window = [IntPtr]::Zero
$checkbox = [IntPtr]::Zero
$stages = @()
function Save-WindowState([string]$stage) {
  Save-WizardImage $window $stage
  $controls = @([UninstallWindow]::Children($window) | ForEach-Object {
    [pscustomobject]@{Handle=$_.ToInt64();Visible=[UninstallWindow]::IsWindowVisible($_);Enabled=[UninstallWindow]::IsWindowEnabled($_);Text=[UninstallWindow]::Text($_)}
  })
  $windows = @([UninstallWindow]::Windows([uint32]$process.Id) | ForEach-Object {
    [pscustomobject]@{Handle=$_.ToInt64();Title=[UninstallWindow]::Text($_);Controls=@([UninstallWindow]::Children($_) | ForEach-Object { [UninstallWindow]::Text($_) })}
  })
  $script:stages += [pscustomobject]@{Stage=$stage;ProcessExited=$process.HasExited;Windows=$windows;Controls=$controls}
  $stages | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath ($Report + '.stages.json') -Encoding utf8
}
try {
  while ([DateTime]::UtcNow -lt $deadline) {
    if ($process.HasExited) { throw 'Isolated uninstaller exited before showing its window' }
    $window = [UninstallWindow]::Main([uint32]$process.Id)
    if ($window -ne [IntPtr]::Zero) {
      $next = [UninstallWindow]::GetDlgItem($window, 1)
      if ($next -ne [IntPtr]::Zero -and [UninstallWindow]::IsWindowEnabled($next)) {
        Save-WindowState 'confirmation'
        [UninstallWindow]::PostMessage($window, 0x0111, [IntPtr]1, $next) | Out-Null
        break
      }
    }
    Start-Sleep -Milliseconds 30
  }
  while ([DateTime]::UtcNow -lt $deadline) {
    if ($process.HasExited) { throw 'Isolated uninstaller exited before showing memory options' }
    foreach ($child in [UninstallWindow]::Children($window)) {
      if ([UninstallWindow]::Text($child) -eq '同时删除记忆数据（不可恢复）') { $checkbox = $child; break }
    }
    if ($checkbox -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 30
  }
  if ($checkbox -eq [IntPtr]::Zero) { throw 'Memory deletion checkbox was not shown' }
  Save-WindowState 'memory-options'
  $defaultState = [UninstallWindow]::SendMessage($checkbox, 0x00F0, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32()
  if ($defaultState -ne 0) { throw 'Memory deletion checkbox must be unchecked by default' }
  $texts = @([UninstallWindow]::Children($window) | ForEach-Object { [UninstallWindow]::Text($_) })
  if (-not ($texts -join "`n").Contains($StateRoot)) { throw 'Saved memory data directory is not visible' }
  if ($Purge) {
    [UninstallWindow]::SendMessage($checkbox, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
  }
  $selectedState = [UninstallWindow]::SendMessage($checkbox, 0x00F0, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32()
  if ($selectedState -ne [int]$Purge.IsPresent) { throw 'Checkbox did not retain the selected state' }
  # Exercise going back and forward: the visible choice must match the state used
  # by the uninstall section, rather than resetting during page recreation.
  [UninstallWindow]::PostMessage($window, 0x0111, [IntPtr]3, [UninstallWindow]::GetDlgItem($window, 3)) | Out-Null
  Start-Sleep -Milliseconds 100
  [UninstallWindow]::PostMessage($window, 0x0111, [IntPtr]1, [UninstallWindow]::GetDlgItem($window, 1)) | Out-Null
  Start-Sleep -Milliseconds 100
  $recreated = @([UninstallWindow]::Children($window) | Where-Object { [UninstallWindow]::Text($_) -eq '同时删除记忆数据（不可恢复）' })
  if ($recreated.Count -ne 1) { throw 'Memory options page was not recreated' }
  $restoredState = [UninstallWindow]::SendMessage($recreated[0], 0x00F0, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32()
  if ($restoredState -ne $selectedState) { throw 'Back navigation reset the deletion choice' }
  Save-WindowState 'memory-options-restored'
  [UninstallWindow]::PostMessage($window, 0x0111, [IntPtr]1, [UninstallWindow]::GetDlgItem($window, 1)) | Out-Null
  if ($Purge) {
    foreach ($answer in 7,6) {
      $dialog = [IntPtr]::Zero
      $until = [DateTime]::UtcNow.AddSeconds(5)
      while ($dialog -eq [IntPtr]::Zero -and [DateTime]::UtcNow -lt $until) {
        foreach ($candidate in [UninstallWindow]::Windows([uint32]$process.Id)) {
          if ($candidate -eq $window) { continue }
          $message = [UninstallWindow]::Children($candidate) | ForEach-Object { [UninstallWindow]::Text($_) }
          if (($message -join "`n").Contains($StateRoot) -and ($message -join "`n").Contains('永久删除记忆数据和模型')) { $dialog = $candidate; break }
        }
        Start-Sleep -Milliseconds 30
      }
      if ($dialog -eq [IntPtr]::Zero) { throw 'Missing permanent deletion confirmation' }
      Save-WizardImage $dialog 'delete-confirm'
      $defaultId = [UninstallWindow]::SendMessage($dialog, 0x0400, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32() -band 0xffff
      if ($defaultId -ne 7) { throw "Expected No as default, got $defaultId" }
      $button = [UninstallWindow]::GetDlgItem($dialog, $answer)
      [UninstallWindow]::SendMessage($button, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
      if ($answer -eq 7) {
        if (!(Test-Path -LiteralPath $StateRoot) -or (-not [UninstallWindow]::IsWindowEnabled($window))) { throw 'Declining deletion must return to the wizard' }
        [UninstallWindow]::PostMessage($window, 0x0111, [IntPtr]1, [UninstallWindow]::GetDlgItem($window, 1)) | Out-Null
      }
    }
  }
  while (-not $process.HasExited -and [DateTime]::UtcNow -lt $deadline) {
    $close = [UninstallWindow]::GetDlgItem($window, 1)
    if ($close -ne [IntPtr]::Zero -and [UninstallWindow]::IsWindowEnabled($close)) {
      $label = [UninstallWindow]::Text($close)
      if ($label -match '关闭|完成|Close|Finish') {
        # MUI2 sets the Finish caption before creating the result controls.
        if ($label -match '完成|Finish') {
          $result = [UninstallWindow]::Children($window) | Where-Object { [UninstallWindow]::IsWindowVisible($_) } | ForEach-Object { [UninstallWindow]::Text($_) }
          $expected = if ($Purge) { '已删除所选目录' } else { '模型已保留' }
          if (!(($result -join "`n").Contains($expected)) -or !(($result -join "`n").Contains('重启'))) {
            Start-Sleep -Milliseconds 50
            continue
          }
        }
        Save-WindowState 'uninstall-finish'
        [UninstallWindow]::PostMessage($window, 0x0111, [IntPtr]1, $close) | Out-Null
      }
    }
    Start-Sleep -Milliseconds 30
  }
  if (-not $process.HasExited) { Save-WindowState 'timeout'; throw 'Isolated uninstall UI did not finish' }
  if ($process.ExitCode -ne 0) { throw ('Isolated uninstall UI failed: ' + $process.ExitCode) }
  [pscustomobject]@{DefaultState=$defaultState;SelectedState=$selectedState;RestoredState=$restoredState;VisibleTexts=$texts;Exit=$process.ExitCode} |
    ConvertTo-Json | Set-Content -LiteralPath $Report -Encoding utf8
} finally {
  if (-not $process.HasExited) { $process.Kill(); $process.WaitForExit() }
  # Windows can retain the mapped image briefly after the process signals exit.
  # Join it, then bound retries of this private copy; a persistent lock still fails.
  $process.WaitForExit()
  $process.Dispose()
  $cleanupDeadline = [DateTime]::UtcNow.AddSeconds(5)
  while (Test-Path -LiteralPath $runner) {
    try { Remove-Item -LiteralPath $runner -Force; break }
    catch {
      if ([DateTime]::UtcNow -ge $cleanupDeadline) { throw }
      Start-Sleep -Milliseconds 50
    }
  }
}
