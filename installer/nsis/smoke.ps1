# 装机冒烟：shim 拦 opencode service + 预检 + /D= temp + temp XDG。
# 验：预检过 → 静默装 exit 0 → 载荷关键件/manifest/node_modules/runtime zip 落位 →
# 注册表两键指向 temp → shim 拦下 service、无 restart → 静默卸载清干净 → 清两键。
# 用法：.\smoke.ps1            # 跑 dist 里最新的 exe
#       .\smoke.ps1 -Version 0.3.8
param([string]$Version = "")
$ErrorActionPreference = "Stop"

$Repo     = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$DistDir  = Join-Path $Repo "installer\nsis\dist"
if (-not $Version) {
  $Newest = Get-ChildItem (Join-Path $DistDir "mem-plus-installer-*.exe") -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($Newest) { $Version = ($Newest.BaseName -replace '^mem-plus-installer-', '') }
}
$Exe      = Join-Path $DistDir "mem-plus-installer-$Version.exe"
$SmokeRoot = Join-Path $env:LOCALAPPDATA ("Temp\opencode\smoke" + ($Version -replace '\.', '') + "-" + [guid]::NewGuid().ToString("N"))
$TestDir  = Join-Path $SmokeRoot "inst"
$CfgRoot  = Join-Path $SmokeRoot "xdg"
$ShimDir  = Join-Path $SmokeRoot "ocshim"
$ShimLog  = Join-Path $SmokeRoot "shim.log"
$Results  = @()
$InstallAttempted = $false
$Restored = $true
$RegistryBackups = @()
$ShortcutBackups = @()
$SavedEnv = @{}
$StartMenu = Join-Path ([Environment]::GetFolderPath("Programs")) "mem-plus"
$StartMenuExisted = Test-Path -LiteralPath $StartMenu

function Check([string]$name, [bool]$pass, [string]$detail = "") {
  $script:Results += [pscustomobject]@{ name = $name; pass = $pass; detail = $detail }
  "{0}  {1}{2}" -f $(if ($pass) { "PASS" } else { "FAIL" }), $name, $(if ($detail) { "  | " + $detail } else { "" })
}

if (-not (Test-Path $Exe)) { throw "FATAL: exe missing $Exe" }
Get-Command bun -ErrorAction Stop | Out-Null
New-Item -ItemType Directory -Path $SmokeRoot | Out-Null
New-Item -ItemType Directory -Path $TestDir, $CfgRoot, $ShimDir, (Join-Path $SmokeRoot "scratch") | Out-Null
foreach ($name in @("PATH", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_DIR", "TEMP", "TMP")) {
  $SavedEnv[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}

# NSIS also writes the two per-user registry keys and two Start Menu shortcuts.
# Export before touching them; restore even when capture, install or uninstall fails.
try {
  $registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry32)
  try {
    foreach ($key in @("Software\mem-plus", "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus")) {
      $existing = $registry.OpenSubKey($key)
      $exists = $null -ne $existing
      if ($existing) { $existing.Dispose() }
      $backup = Join-Path $SmokeRoot ("registry-" + $RegistryBackups.Count + ".reg")
      if ($exists) {
        & reg.exe export "HKCU\$key" $backup /y /reg:32 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Cannot back up HKCU\$key" }
      }
      $RegistryBackups += [pscustomobject]@{ key = $key; exists = $exists; file = $backup }
    }
  } finally { $registry.Dispose() }
  foreach ($name in @("打开插件文件夹.lnk", "卸载 mem-plus.lnk")) {
    $path = Join-Path $StartMenu $name
    $exists = Test-Path -LiteralPath $path
    $backup = Join-Path $SmokeRoot ("shortcut-" + $ShortcutBackups.Count + ".lnk")
    if ($exists) { Copy-Item -LiteralPath $path -Destination $backup }
    $ShortcutBackups += [pscustomobject]@{ path = $path; exists = $exists; file = $backup }
  }

# ---- shim：service 子命令恒失败（装机会重启机主 service 的实害防线），其余转发 ----
$RealOcCmd = (Get-Command opencode.cmd -ErrorAction Stop).Source
$ShimBody = "@echo off`r`necho %* >> `"$ShimLog`"`r`nif /I `"%~1`"==`"service`" exit /b 1`r`n`"$RealOcCmd`" %*`r`n"
Set-Content (Join-Path $ShimDir "opencode.cmd") -Value $ShimBody -Encoding ascii
$OldPath = $env:PATH
$env:PATH = $ShimDir + ";" + $OldPath
$env:XDG_CONFIG_HOME = $CfgRoot
Remove-Item Env:\OPENCODE_CONFIG_DIR -ErrorAction SilentlyContinue
$env:TEMP = Join-Path $SmokeRoot "scratch"
$env:TMP = $env:TEMP

# ---- 预检（failing control）：不过就不许跑安装 ----
cmd /c "opencode service status" | Out-Null
$PreStatus = $LASTEXITCODE
$PrePaths = (cmd /c "opencode debug paths config" | Out-String).Trim()
$ExpectCfg = Join-Path $CfgRoot "opencode"
$FirstOc = (cmd /c "where opencode" | Select-Object -First 1).Trim()
$PreShim = ($FirstOc -eq (Join-Path $ShimDir "opencode.cmd")) -and
           (@(Get-Content $ShimLog | Where-Object { $_ -eq "service status " -or $_ -eq "service status" }).Count -eq 1)
$PreOk = ($PreStatus -eq 1) -and ($PrePaths -eq $ExpectCfg) -and $PreShim
Check "预检：首个 opencode 为 shim 且记录拦截" $PreShim
Check "预检：service status 被 shim 拦（exit!=0）" ($PreStatus -ne 0) "exit=$PreStatus"
Check "预检：debug paths config 转发且走 temp XDG" ($PrePaths -eq $ExpectCfg) "got=$PrePaths expect=$ExpectCfg"
if (-not $PreOk) {
  Write-Output "PRECHECK FAILED - install not run."
  throw "Service isolation precheck failed"
}

# ---- 静默安装 ----
$InstallAttempted = $true
$p = Start-Process -FilePath $Exe -ArgumentList "/S", "/D=$TestDir" -PassThru -Wait
Check "静默安装 exit 0" ($p.ExitCode -eq 0) "exit=$($p.ExitCode)"
if ($p.ExitCode -ne 0) { throw "Installer failed ($($p.ExitCode))" }

# ---- 载荷 ----
$RtJson = Get-Content (Join-Path $Repo "plugin\serve\runtime.json") -Raw | ConvertFrom-Json
$RtName = "llama-$($RtJson.tag)-bin-win-vulkan-x64.zip"
Check "Uninstall.exe 在位" (Test-Path (Join-Path $TestDir "Uninstall.exe"))
Check "server.mjs 在位" (Test-Path (Join-Path $TestDir "plugin\serve\server.mjs"))
Check "runtime.json 在位" (Test-Path (Join-Path $TestDir "plugin\serve\runtime.json"))
$ManifestPath = Join-Path $TestDir ".mem-plus-payload-files.txt"
Check "payload 清单在位（.mem-plus-payload-files.txt）" (Test-Path $ManifestPath)
$lines = @(Get-Content $ManifestPath -ErrorAction SilentlyContinue)
# Compare against the build manifest rather than a number counted by hand: the
# payload grows by a file whenever a source file is added, and a hardcoded
# expectation then fails on a build that is actually correct.
$Expected = @(Get-Content (Join-Path $Repo "installer\nsis\payload-files.txt") -ErrorAction SilentlyContinue)
Check "清单行数与打包一致" ($lines.Count -eq $Expected.Count -and $Expected.Count -gt 0) "count=$($lines.Count) expected=$($Expected.Count)"
$HashFailures = @()
foreach ($line in Get-Content (Join-Path $Repo "installer\nsis\payload-hashes.txt")) {
  $relative, $expectedHash = $line -split '\|', 2
  $installed = Join-Path $TestDir $relative
  if (-not (Test-Path -LiteralPath $installed -PathType Leaf) -or
      (Get-FileHash -LiteralPath $installed -Algorithm SHA256).Hash -ne $expectedHash) { $HashFailures += $relative }
}
Check "安装副本全部载荷 SHA256 与构建一致" ($HashFailures.Count -eq 0) "files=$($lines.Count) mismatches=$($HashFailures.Count)"
if ($HashFailures.Count) { throw "Installed payload differs: $($HashFailures -join ', ')" }
Check "node_modules 落位（npm install 跑过）" (Test-Path (Join-Path $TestDir "node_modules"))
$RtZip = Join-Path $CfgRoot "opencode\mem-plus\runtime\$RtName"
Check "runtime zip 预下载落 StateRoot" (Test-Path $RtZip) $RtZip
Check "runtime zip SHA256 与钉死版本一致" ((Get-FileHash -LiteralPath $RtZip).Hash -eq $RtJson.assets.vulkan.sha256)

# ---- 注册表 ----
$InstDirReg = (Get-ItemProperty "HKCU:\Software\mem-plus" -Name InstallDir -ErrorAction SilentlyContinue).InstallDir
Check "HKCU InstallDir = temp 路径" ($InstDirReg -eq $TestDir) "got=$InstDirReg"
$Uninst = Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" -ErrorAction SilentlyContinue
Check "Uninstall 键在且指向 temp" ($null -ne $Uninst -and $Uninst.InstallLocation -eq $TestDir) "loc=$($Uninst.InstallLocation)"

# Installed entrypoint, event hooks, real capture files, restart recovery and index.
& bun (Join-Path $Repo "scripts\probe-installed-capture.mts") $TestDir (Join-Path $SmokeRoot "capture")
Check "安装副本捕获与进程重启恢复（受控模型）" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Installed capture probe failed" }
$UserModel = Join-Path $TestDir "models\user-owned.keep"
New-Item -ItemType Directory -Path (Split-Path $UserModel -Parent) -Force | Out-Null
Set-Content -LiteralPath $UserModel -Value "user-owned-model-sentinel" -NoNewline
$UserModelHash = (Get-FileHash -LiteralPath $UserModel).Hash
$UserMemory = Join-Path $CfgRoot "opencode\mem-plus\workspace\memory\user-owned.md"
New-Item -ItemType Directory -Path (Split-Path $UserMemory -Parent) -Force | Out-Null
Set-Content -LiteralPath $UserMemory -Value "user-owned-memory-sentinel" -NoNewline
$UserMemoryHash = (Get-FileHash -LiteralPath $UserMemory).Hash

# ---- shim 实害防线：status 拦下、无 restart ----
$ShimLines = @(Get-Content $ShimLog -ErrorAction SilentlyContinue)
Check "shim 拦到 service status" (@($ShimLines | Where-Object { $_ -match "^service status" }).Count -ge 1) ($ShimLines -join " / ")
Check "无 service restart（机主 service 未被碰）" (@($ShimLines | Where-Object { $_ -match "service restart" }).Count -eq 0)

} catch {
  Check "装机与捕获测试无异常" $false $_.Exception.Message
} finally {
try {
if ($InstallAttempted -and (Test-Path (Join-Path $TestDir "Uninstall.exe"))) {

# ---- 静默卸载 ----
# The uninstaller reads registration; never run it against another installation.
$Registered = (Get-ItemProperty "HKCU:\Software\mem-plus" -ErrorAction SilentlyContinue).InstallDir
if ($Registered -ne $TestDir) { throw "Refusing uninstall: registration is not the isolated test directory" }
$Un = Start-Process -FilePath (Join-Path $TestDir "Uninstall.exe") -ArgumentList "/S" -PassThru -Wait
Check "静默卸载 exit 0" ($Un.ExitCode -eq 0) "exit=$($Un.ExitCode)"
$Deadline = [DateTime]::UtcNow.AddSeconds(15)
while ((Test-Path (Join-Path $TestDir "Uninstall.exe")) -and [DateTime]::UtcNow -lt $Deadline) { Start-Sleep -Milliseconds 100 }
Check "卸载后 Uninstall.exe 已删" (-not (Test-Path (Join-Path $TestDir "Uninstall.exe")))
$LeftFiles = @(Get-ChildItem $TestDir -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.FullName -ne $UserModel })
Check "载荷清空，仅保留用户模型标记" ($LeftFiles.Count -eq 0) "left=$($LeftFiles.Count)"
if ($UserModel) { Check "卸载保留用户模型" ((Get-FileHash -LiteralPath $UserModel).Hash -eq $UserModelHash) }
if ($UserMemory) { Check "卸载保留独立记忆目录" ((Get-FileHash -LiteralPath $UserMemory).Hash -eq $UserMemoryHash) }
$RegLeft = @()
if (Test-Path "HKCU:\Software\mem-plus") { $RegLeft += "Software\mem-plus" }
if (Test-Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus") { $RegLeft += "Uninstall\mem-plus" }
Check "卸载后两注册表键已清" ($RegLeft.Count -eq 0) ($RegLeft -join ", ")
}
$ShimLines = @(Get-Content $ShimLog -ErrorAction SilentlyContinue)
Check "安装与卸载均无 service restart" (@($ShimLines | Where-Object { $_ -match "service restart" }).Count -eq 0)
} catch {
  Check "卸载清理无异常" $false $_.Exception.Message
} finally {

# ---- 收尾：强制清两键 + 还原 env + 删 temp ----
# Restore original registration and shortcuts instead of deleting the user's state.
if ($InstallAttempted) {
  foreach ($backup in $RegistryBackups) {
    try {
      Remove-Item -LiteralPath ("Registry::HKEY_CURRENT_USER\" + $backup.key) -Recurse -Force -ErrorAction SilentlyContinue
      if ($backup.exists) {
        & reg.exe import $backup.file /reg:32 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Cannot restore HKCU\$($backup.key)" }
        $verify = $backup.file + ".restored"
        & reg.exe export "HKCU\$($backup.key)" $verify /y /reg:32 | Out-Null
        if ($LASTEXITCODE -ne 0 -or (Get-FileHash $verify).Hash -ne (Get-FileHash $backup.file).Hash) {
          throw "Registry restore mismatch: HKCU\$($backup.key)"
        }
      } elseif (Test-Path -LiteralPath ("Registry::HKEY_CURRENT_USER\" + $backup.key)) {
        throw "Test registry key remains: HKCU\$($backup.key)"
      }
      Check "恢复原注册表 $($backup.key)" $true
    } catch { $Restored = $false; Check "恢复原注册表 $($backup.key)" $false $_.Exception.Message }
  }
  foreach ($backup in $ShortcutBackups) {
    try {
      if ($backup.exists) {
        New-Item -ItemType Directory -Path $StartMenu -Force | Out-Null
        Copy-Item -LiteralPath $backup.file -Destination $backup.path -Force
        if ((Get-FileHash -LiteralPath $backup.path).Hash -ne (Get-FileHash -LiteralPath $backup.file).Hash) {
          throw "Shortcut restore mismatch: $($backup.path)"
        }
      } else { Remove-Item -LiteralPath $backup.path -Force -ErrorAction SilentlyContinue }
      Check "恢复原快捷方式 $([IO.Path]::GetFileName($backup.path))" $true
    } catch { $Restored = $false; Check "恢复原快捷方式" $false $_.Exception.Message }
  }
  if (-not $StartMenuExisted -and (Test-Path -LiteralPath $StartMenu) -and
      @(Get-ChildItem -LiteralPath $StartMenu -Force).Count -eq 0) { Remove-Item -LiteralPath $StartMenu }
}
foreach ($name in $SavedEnv.Keys) { [Environment]::SetEnvironmentVariable($name, $SavedEnv[$name], "Process") }
}
}

$Failed = @($Results | Where-Object { -not $_.pass })
Write-Output ""
Write-Output ("==== {0}/{1} PASS ====" -f ($Results.Count - $Failed.Count), $Results.Count)
foreach ($f in $Failed) { Write-Output ("FAIL: {0} | {1}" -f $f.name, $f.detail) }
if ($Restored) { Remove-Item -LiteralPath $SmokeRoot -Recurse -Force }
else { Write-Output "Recovery backups retained at $SmokeRoot" }
if ($Failed.Count -gt 0) { exit 1 }
