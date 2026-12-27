# 装机冒烟：shim 拦 opencode service + 预检 + /D= temp + temp XDG。
# 验：预检过 → 静默装 exit 0 → 载荷关键件/manifest/node_modules/runtime zip 落位 →
# 注册表两键指向 temp → shim 拦下 service、无 restart → 静默卸载清干净 → 清两键。
# 用法：.\smoke.ps1            # 跑 dist 里最新的 exe
#       .\smoke.ps1 -Version 0.3.8
param([string]$Version = "", [string]$ScreenshotDir = "")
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
$ExpectedStateRoot = Join-Path $CfgRoot "opencode\mem-plus"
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
$NodeExe = (Get-Command node -ErrorAction Stop).Source

function Check([string]$name, [bool]$pass, [string]$detail = "") {
  $script:Results += [pscustomobject]@{ name = $name; pass = $pass; detail = $detail }
  "{0}  {1}{2}" -f $(if ($pass) { "PASS" } else { "FAIL" }), $name, $(if ($detail) { "  | " + $detail } else { "" })
}

function Wait-InstallerFailure([System.Diagnostics.Process]$Installer, [string]$CallsFile, [string]$Scenario) {
  # The dependency case runs the real payload verifier before it reaches npm.
  # Budget that work like the upgrade reader, then keep the 20 s silent-exit check.
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    while (-not (Test-Path -LiteralPath $CallsFile)) {
      if ($Installer.WaitForExit(100)) {
        if (-not (Test-Path -LiteralPath $CallsFile)) { throw "$Scenario exited before invoking the failure shim" }
        break
      }
      if ($timer.ElapsedMilliseconds -ge 120000) { throw "$Scenario did not reach the failure shim in 120 s" }
    }
    $setupMs = $timer.ElapsedMilliseconds
    if (-not $Installer.WaitForExit(20000)) { throw "$Scenario did not exit within 20 s of the failure shim" }
    Write-Output "$Scenario setup=${setupMs}ms exitAfterShim=$($timer.ElapsedMilliseconds - $setupMs)ms"
  } finally {
    if (-not $Installer.HasExited) {
      $Installer.Kill($true)
      $Installer.WaitForExit()
    }
  }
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
# No branch invokes the real CLI. The old forwarding branch also shared host
# service state, so even debug-path discovery is answered by this test fixture.
$ExpectCfg = Join-Path $CfgRoot "opencode"
$ShimBody = "@echo off`r`necho %* >> `"$ShimLog`"`r`nif /I `"%~1`"==`"service`" exit /b 1`r`nif /I `"%~1 %~2 %~3`"==`"debug paths config`" (`r`necho $ExpectCfg`r`nexit /b 0`r`n)`r`nexit /b 97`r`n"
Set-Content (Join-Path $ShimDir "opencode.cmd") -Value $ShimBody -Encoding ascii
$OldPath = $env:PATH
$env:PATH = $ShimDir + ";" + $OldPath
$env:XDG_CONFIG_HOME = $CfgRoot
Remove-Item Env:\OPENCODE_CONFIG_DIR -ErrorAction SilentlyContinue
$env:TEMP = Join-Path $SmokeRoot "scratch"
$env:TMP = $env:TEMP

# ---- 预检（failing control）：不过就不许跑安装 ----
$FirstOc = (cmd /d /c "where opencode" | Select-Object -First 1).Trim()
if ($FirstOc -ne (Join-Path $ShimDir "opencode.cmd")) { throw "Service shim is not first on PATH" }
cmd /c "opencode service status" | Out-Null
$PreStatus = $LASTEXITCODE
$PrePaths = (cmd /c "opencode debug paths config" | Out-String).Trim()
$ExpectCfg = Join-Path $CfgRoot "opencode"
$PreShim = ($FirstOc -eq (Join-Path $ShimDir "opencode.cmd")) -and
           (@(Get-Content $ShimLog | Where-Object { $_ -eq "service status " -or $_ -eq "service status" }).Count -eq 1)
$PreOk = ($PreStatus -eq 1) -and ($PrePaths -eq $ExpectCfg) -and $PreShim
Check "预检：首个 opencode 为 shim 且记录拦截" $PreShim
Check "预检：service status 被 shim 拦（exit!=0）" ($PreStatus -ne 0) "exit=$PreStatus"
Check "预检：debug paths config 由 shim 返回 temp XDG" ($PrePaths -eq $ExpectCfg) "got=$PrePaths expect=$ExpectCfg"
if (-not $PreOk) {
  Write-Output "PRECHECK FAILED - install not run."
  throw "Service isolation precheck failed"
}

& pwsh -NoProfile -File (Join-Path $Repo "qa\probes\probe-uninstall-ui-cleanup.ps1")
Check "卸载 UI 探针临时文件占用与有界清理回归" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Uninstall UI cleanup probe failed" }
& $NodeExe (Join-Path $Repo "qa\probes\probe-installer-uninstall.mjs")
Check "卸载占用、失败重试、数据边界与复选框回归" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Isolated uninstall probe failed" }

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
Check "embedding-queue.mjs 在位" (Test-Path (Join-Path $TestDir "plugin\serve\embedding-queue.mjs"))
Check "embedding-http.mjs 在位" (Test-Path (Join-Path $TestDir "plugin\serve\embedding-http.mjs"))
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

# Exercise an upgrade while an independent process repeatedly opens the two
# changed live entry paths. The reader accepts complete old/new bytes only.
$UpgradeKeepFiles = @((Join-Path $TestDir "models\upgrade-user.keep"), (Join-Path $TestDir "upgrade-user.keep"))
$UpgradeObsolete = Join-Path $TestDir "plugin\src\obsolete-upgrade-probe.js"
$WatchFile = Join-Path $SmokeRoot "upgrade-reader.cjs"
$WatchConfig = Join-Path $SmokeRoot "upgrade-reader.json"
$WatchReady = Join-Path $SmokeRoot "upgrade-reader.ready"
$WatchStop = Join-Path $SmokeRoot "upgrade-reader.stop"
$WatchResult = Join-Path $SmokeRoot "upgrade-reader-result.json"
$Watcher = $null
try {
  foreach ($file in $UpgradeKeepFiles) {
    New-Item -ItemType Directory -Path (Split-Path $file -Parent) -Force | Out-Null
    Set-Content -LiteralPath $file -Value "upgrade-user-owned-sentinel" -NoNewline
  }
  Set-Content -LiteralPath $UpgradeObsolete -Value "export const obsoleteUpgradeProbe = true;" -Encoding utf8NoBOM
  Add-Content -LiteralPath $ManifestPath -Value "plugin\src\obsolete-upgrade-probe.js" -Encoding ascii
  $Watches = @()
  foreach ($relative in @("plugin\src\index.ts", "plugin\src\model\client.ts")) {
    $file = Join-Path $TestDir $relative
    $newHash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    Add-Content -LiteralPath $file -Value "`n// Isolated old-generation upgrade fixture." -Encoding utf8NoBOM
    $oldHash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    $Watches += [pscustomobject]@{ file = $file; allowed = @($oldHash, $newHash) }
  }
  [pscustomobject]@{ watches = $Watches; ready = $WatchReady; stop = $WatchStop; result = $WatchResult } |
    ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $WatchConfig -Encoding utf8NoBOM
  @'
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let reads = 0; const errors = []; const deadline = Date.now() + 120000;
function sample() {
  for (const watch of config.watches) {
    try {
      const hash = createHash("sha256").update(fs.readFileSync(watch.file)).digest("hex");
      reads++;
      if (!watch.allowed.includes(hash) && errors.length < 20) errors.push({ file: watch.file, error: "partial or unexpected payload" });
    } catch (error) { if (errors.length < 20) errors.push({ file: watch.file, error: error.code }); }
  }
}
function finish(timeout) {
  sample();
  if (timeout) errors.push({ error: "upgrade reader timed out" });
  fs.writeFileSync(config.result, JSON.stringify({ reads, errors }));
  process.exit(errors.length ? 1 : 0);
}
sample(); fs.writeFileSync(config.ready, "ready");
setInterval(() => { sample(); if (fs.existsSync(config.stop)) finish(false); else if (Date.now() > deadline) finish(true); }, 10);
'@ | Set-Content -LiteralPath $WatchFile -Encoding utf8NoBOM
  $Watcher = Start-Process -FilePath (Get-Command node -ErrorAction Stop).Source -ArgumentList ('"' + $WatchFile + '"'), ('"' + $WatchConfig + '"') -WindowStyle Hidden -PassThru
  $ReadyDeadline = [DateTime]::UtcNow.AddSeconds(5)
  while (-not (Test-Path -LiteralPath $WatchReady) -and -not $Watcher.HasExited -and [DateTime]::UtcNow -lt $ReadyDeadline) { Start-Sleep -Milliseconds 25 }
  if (-not (Test-Path -LiteralPath $WatchReady)) { throw "Upgrade reader did not become ready" }
  $Upgrade = Start-Process -FilePath $Exe -ArgumentList "/S", "/D=$TestDir" -PassThru -Wait
  Check "覆盖升级 exit 0" ($Upgrade.ExitCode -eq 0)
  if ($Upgrade.ExitCode -ne 0) { throw "Isolated upgrade failed" }
  Set-Content -LiteralPath $WatchStop -Value "stop" -NoNewline
  if (-not $Watcher.WaitForExit(5000)) { throw "Upgrade reader did not finish" }
  $ReadResult = Get-Content -LiteralPath $WatchResult -Raw | ConvertFrom-Json
  $ReadOk = $ReadResult.reads -gt 1 -and @($ReadResult.errors).Count -eq 0
  Check "覆盖升级期间入口连续可读且只有完整旧版或新版" $ReadOk ("reads=" + $ReadResult.reads + " errors=" + @($ReadResult.errors).Count)
  if (-not $ReadOk) { throw ("Upgrade exposed missing or partial payload: " + ($ReadResult.errors | ConvertTo-Json -Compress)) }
  $UpgradeHashFailures = @()
  foreach ($line in Get-Content (Join-Path $Repo "installer\nsis\payload-hashes.txt")) {
    $relative, $expectedHash = $line -split '\|', 2
    $file = Join-Path $TestDir $relative
    if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expectedHash) { $UpgradeHashFailures += $relative }
  }
  Check "覆盖升级后全部载荷哈希一致" ($UpgradeHashFailures.Count -eq 0) ("mismatches=" + $UpgradeHashFailures.Count)
  if ($UpgradeHashFailures.Count) { throw "Upgraded payload hash mismatch" }
  Check "覆盖升级清除旧清单记录的废弃模块" (-not (Test-Path -LiteralPath $UpgradeObsolete))
  $KeepOk = @($UpgradeKeepFiles | Where-Object { -not (Test-Path -LiteralPath $_) -or (Get-Content -LiteralPath $_ -Raw) -ne "upgrade-user-owned-sentinel" }).Count -eq 0
  Check "覆盖升级保留用户模型和未登记文件" $KeepOk
  $TemporaryFiles = @(Get-ChildItem -LiteralPath $TestDir -Recurse -File -Filter ".mem-plus-update-*.tmp")
  Check "覆盖升级没有遗留临时发布文件" ($TemporaryFiles.Count -eq 0)
} finally {
  if ($Watcher -and -not $Watcher.HasExited) {
    Set-Content -LiteralPath $WatchStop -Value "stop" -NoNewline
    if (-not $Watcher.WaitForExit(3000)) { $Watcher.Kill(); $Watcher.WaitForExit() }
  }
  foreach ($file in $UpgradeKeepFiles) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
}

# Both helper runtimes failing must abort before any live payload is deleted.
# This also proves the silent failure route cannot hang behind a modal dialog.
$FailureShims = Join-Path $SmokeRoot "failed-helpers"
$HelperCalls = Join-Path $SmokeRoot "helper-calls.txt"
New-Item -ItemType Directory -Path $FailureShims | Out-Null
Set-Content -LiteralPath (Join-Path $FailureShims "node.cmd") -Value "@echo node>>`"$HelperCalls`"`r`n@exit /b 95" -Encoding ascii
Set-Content -LiteralPath (Join-Path $FailureShims "bun.cmd") -Value "@echo bun>>`"$HelperCalls`"`r`n@exit /b 96" -Encoding ascii
$UpgradePath = $env:PATH
try {
  $env:PATH = $FailureShims + ";" + $UpgradePath
  cmd /c "node --version" | Out-Null
  $NodeFailure = $LASTEXITCODE
  cmd /c "bun --version" | Out-Null
  $BunFailure = $LASTEXITCODE
  $FailurePrecheck = $NodeFailure -eq 95 -and $BunFailure -eq 96
  Check "失败升级预检：node 与 bun 均由失败 shim 拦截" $FailurePrecheck
  if (-not $FailurePrecheck) { throw "Failed-helper isolation precheck failed" }
  Remove-Item -LiteralPath $HelperCalls -Force
  $FailedUpgrade = Start-Process -FilePath $Exe -ArgumentList "/S", "/D=$TestDir" -PassThru
  Wait-InstallerFailure $FailedUpgrade $HelperCalls "Silent failed upgrade"
  $FailureExitCode = $FailedUpgrade.ExitCode
  if ($null -eq $FailureExitCode) { throw "Failed upgrade exit code was not available" }
  $Helpers = (Get-Content -LiteralPath $HelperCalls) -join ","
  Check "两个 helper 失败时安装器返回失败而非完整删写" ($FailureExitCode -ne 0 -and $Helpers -eq "node,bun") "exit=$FailureExitCode calls=$Helpers"
} finally { $env:PATH = $UpgradePath }
$FailureHashChanges = @()
foreach ($line in Get-Content (Join-Path $Repo "installer\nsis\payload-hashes.txt")) {
  $relative, $expectedHash = $line -split '\|', 2
  $file = Join-Path $TestDir $relative
  if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expectedHash) { $FailureHashChanges += $relative }
}
Check "失败升级保留完整的既有载荷" ($FailureHashChanges.Count -eq 0) ("changed=" + $FailureHashChanges.Count)
if ($FailureHashChanges.Count) { throw "Failed upgrade changed the installed payload" }

# Package-manager failures must fail the actual installer before SecReload.
# Payload publication still uses real Node; only npm/bun installation is blocked.
$DependencyShims = Join-Path $SmokeRoot "dependency-shims"
$DependencyCalls = Join-Path $SmokeRoot "dependency-calls.txt"
New-Item -ItemType Directory -Path $DependencyShims | Out-Null
Set-Content -LiteralPath (Join-Path $DependencyShims "npm.cmd") -Value "@echo npm>>`"$DependencyCalls`"`r`n@exit /b 17`r`n" -Encoding ascii
Set-Content -LiteralPath (Join-Path $DependencyShims "bun.cmd") -Value "@echo bun>>`"$DependencyCalls`"`r`n@exit /b 19`r`n" -Encoding ascii
$DependencyPath = $env:PATH
$ServiceCallsBefore = @(Get-Content -LiteralPath $ShimLog | Where-Object { $_ -match "^service " }).Count
try {
  $env:PATH = $DependencyShims + ";" + $DependencyPath
  cmd /c "npm --version" | Out-Null
  $NpmControl = $LASTEXITCODE
  cmd /c "bun --version" | Out-Null
  $BunControl = $LASTEXITCODE
  $DependencyPrecheck = $NpmControl -eq 17 -and $BunControl -eq 19
  Check "dependency failure isolation precheck" $DependencyPrecheck
  if (-not $DependencyPrecheck) { throw "Dependency failure isolation precheck failed" }
  Remove-Item -LiteralPath $DependencyCalls -Force
  $FailedDependencies = Start-Process -FilePath $Exe -ArgumentList "/S", "/D=$TestDir" -PassThru
  Wait-InstallerFailure $FailedDependencies $DependencyCalls "Failed dependency install"
  Check "dependency installation failure returns nonzero" ($FailedDependencies.ExitCode -ne 0 -and $null -ne $FailedDependencies.ExitCode) ("exit=" + $FailedDependencies.ExitCode)
  $ManagerCalls = @(Get-Content -LiteralPath $DependencyCalls)
  Check "npm failure attempts Bun exactly once" (($ManagerCalls -join ",") -eq "npm,bun") ($ManagerCalls -join ",")
  $ServiceCallsAfter = @(Get-Content -LiteralPath $ShimLog | Where-Object { $_ -match "^service " }).Count
  Check "dependency failure stops before service reload" ($ServiceCallsAfter -eq $ServiceCallsBefore)
} finally { $env:PATH = $DependencyPath }

& node (Join-Path $Repo "qa\probes\probe-runtime-preparation.mjs") $TestDir
Check "安装副本自动引擎准备退出边界（无真实推理引擎）" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Installed runtime preparation probe failed" }
& bun (Join-Path $Repo "qa\probes\probe-service-lifecycle.mts") $TestDir
Check "安装副本服务停止会取消并排空请求" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Installed service lifecycle probe failed" }
& node --import tsx (Join-Path $Repo "qa\probes\probe-service-process.mts") $TestDir
Check "安装副本子进程归属与 IPC 关停（无真实推理引擎）" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Installed service process probe failed" }
& node (Join-Path $Repo "qa\probes\probe-inference-lifecycle.mjs") $TestDir
Check "安装副本中继关停、子进程回收与启动围栏（无真实推理引擎）" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Installed inference lifecycle probe failed" }
& bun (Join-Path $Repo "qa\probes\probe-hosted-variant.mts") $TestDir
Check "安装副本推理档位目录、保存、重置与受控模型调用" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Installed hosted model variant probe failed" }
Check "node_modules 落位（npm install 跑过）" (Test-Path (Join-Path $TestDir "node_modules"))
$RtZip = Join-Path $CfgRoot "opencode\mem-plus\runtime\$RtName"
Check "runtime zip 预下载落 StateRoot" (Test-Path $RtZip) $RtZip
Check "runtime zip SHA256 与钉死版本一致" ((Get-FileHash -LiteralPath $RtZip).Hash -eq $RtJson.assets.vulkan.sha256)

# ---- 注册表 ----
$InstDirReg = (Get-ItemProperty "HKCU:\Software\mem-plus" -Name InstallDir -ErrorAction SilentlyContinue).InstallDir
Check "HKCU InstallDir = temp 路径" ($InstDirReg -eq $TestDir) "got=$InstDirReg"
$SavedStateRoot = (Get-ItemProperty "HKCU:\Software\mem-plus" -Name StateRoot -ErrorAction SilentlyContinue).StateRoot
$ExpectedStateRoot = Join-Path $CfgRoot "opencode\mem-plus"
Check "HKCU StateRoot = 实际插件数据目录" ($SavedStateRoot -eq $ExpectedStateRoot) "got=$SavedStateRoot"
$UninstallMetadata = Join-Path $TestDir ".mem-plus-uninstall.ini"
$MetadataBytes = [IO.File]::ReadAllBytes($UninstallMetadata)
$MetadataText = [Text.Encoding]::Unicode.GetString($MetadataBytes)
Check "安装身份以 UTF-16 保存，数据根仅记录在注册表" ($MetadataBytes[0] -eq 255 -and $MetadataBytes[1] -eq 254 -and $MetadataText.Contains("InstallDir=$TestDir") -and -not $MetadataText.Contains("StateRoot=") -and $SavedStateRoot -eq $ExpectedStateRoot)
$Uninst = Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" -ErrorAction SilentlyContinue
Check "Uninstall 键在且指向 temp" ($null -ne $Uninst -and $Uninst.InstallLocation -eq $TestDir) "loc=$($Uninst.InstallLocation)"

# Installed entrypoint, event hooks, real capture files, restart recovery and index.
& bun (Join-Path $Repo "qa\probes\probe-installed-capture.mts") $TestDir (Join-Path $SmokeRoot "capture")
Check "安装副本捕获与进程重启恢复（受控模型）" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Installed capture probe failed" }
$ArchiveProbeSource = Get-Content -LiteralPath (Join-Path $Repo "qa\probes\probe-memory-archive.mts") -Raw
$InstallUrl = ([Uri]::new((Resolve-Path -LiteralPath $TestDir).Path)).AbsoluteUri.TrimEnd("/")
$ArchiveProbeSource = $ArchiveProbeSource.Replace('"../../plugin/src/', '"' + $InstallUrl + '/plugin/src/')
$ArchiveProbeSource = $ArchiveProbeSource.Replace('"../../extensions/memory-core/src/', '"' + $InstallUrl + '/extensions/memory-core/src/')
if ($ArchiveProbeSource -match '"\.\./\.\./(plugin|extensions)/') { throw "Installed archive probe has unresolved source imports" }
$InstalledArchiveProbe = Join-Path $SmokeRoot "probe-memory-archive.mts"
Set-Content -LiteralPath $InstalledArchiveProbe -Value $ArchiveProbeSource -Encoding utf8NoBOM
& bun $InstalledArchiveProbe
Check "安装副本归档与 Web 关停回归（含 503）" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { throw "Installed archive probe failed" }
foreach ($ProbeName in @("embedding-budget", "embedding-service", "recall-preparation", "session-boundaries", "web-write-boundaries", "memory-workspace-lock", "capture-history", "index-chunk-conflicts", "memory-source-boundaries")) {
  $ProbeSource = Get-Content -LiteralPath (Join-Path $Repo "qa\probes\probe-$ProbeName.mts") -Raw
  $ProbeSource = $ProbeSource.Replace('"../../plugin/', '"' + $InstallUrl + '/plugin/')
  $ProbeSource = $ProbeSource.Replace('"../../extensions/', '"' + $InstallUrl + '/extensions/')
  if ($ProbeSource -match '"\.\./\.\./(plugin|extensions)/') { throw "Installed $ProbeName probe has unresolved source imports" }
  $InstalledProbe = Join-Path $SmokeRoot "probe-$ProbeName.mts"
  Set-Content -LiteralPath $InstalledProbe -Value $ProbeSource -Encoding utf8NoBOM
  if ($ProbeName -eq "memory-workspace-lock") { & bun $InstalledProbe $TestDir }
  else { & bun $InstalledProbe }
  Check "安装副本调度回归 $ProbeName（无真实推理引擎）" ($LASTEXITCODE -eq 0)
  if ($LASTEXITCODE -ne 0) { throw "Installed $ProbeName probe failed" }
}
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

# Reinstall the final exe, then exercise its real custom page and optional purge.
# Change XDG after installation: the uninstaller must use its persisted root.
$beforeSetup = @(Get-Content $ShimLog | Where-Object { $_ -match '^service ' }).Count
if ($ScreenshotDir) { New-Item -ItemType Directory -Force -Path $ScreenshotDir | Out-Null }
& (Join-Path $Repo 'qa\probes\probe-installer-uninstall-ui.ps1') -Setup $Exe -Uninstaller (Join-Path $TestDir 'Uninstall.exe') -Target $TestDir -StateRoot $ExpectedStateRoot -Report (Join-Path $SmokeRoot 'setup.json') -ScreenshotDir $ScreenshotDir
Check '目录页返回后保留稍后重启，完成安装且未调用 service' ((Test-Path (Join-Path $TestDir 'Uninstall.exe')) -and @(Get-Content $ShimLog | Where-Object { $_ -match '^service ' }).Count -eq $beforeSetup)
$UnrelatedFile = Join-Path $TestDir "unrelated-user.keep"
Set-Content -LiteralPath $UnrelatedFile -Value "unrelated-user-sentinel" -NoNewline
$ChangedXdg = Join-Path $SmokeRoot "changed-xdg"
$OutsideMemory = Join-Path $ChangedXdg "opencode\mem-plus\keep.md"
New-Item -ItemType Directory -Path (Split-Path $OutsideMemory -Parent) -Force | Out-Null
Set-Content -LiteralPath $OutsideMemory -Value "outside-memory-sentinel" -NoNewline
$env:XDG_CONFIG_HOME = $ChangedXdg
& (Join-Path $Repo "qa\probes\probe-installer-uninstall-ui.ps1") -Uninstaller (Join-Path $TestDir "Uninstall.exe") -Target $TestDir -StateRoot $ExpectedStateRoot -Report (Join-Path $SmokeRoot "purge-ui.json") -Purge -ScreenshotDir $ScreenshotDir
Check "最终安装包卸载复选框默认不选、返回保留选择并完成删除" (Test-Path -LiteralPath (Join-Path $SmokeRoot "purge-ui.json"))
Check "勾选删除后原记忆目录与插件模型均已删除" (-not (Test-Path -LiteralPath $ExpectedStateRoot) -and -not (Test-Path -LiteralPath (Join-Path $TestDir "models")))
Check "勾选删除保留无关用户文件" ((Get-Content -LiteralPath $UnrelatedFile -Raw) -eq "unrelated-user-sentinel")
Check "卸载没有按变化后的 XDG 删除其他数据" ((Get-Content -LiteralPath $OutsideMemory -Raw) -eq "outside-memory-sentinel")
Check "勾选删除后卸载入口和两注册表键均已清" (-not (Test-Path -LiteralPath (Join-Path $TestDir "Uninstall.exe")) -and -not (Test-Path "HKCU:\Software\mem-plus") -and -not (Test-Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus"))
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
if ($Restored -and $Failed.Count -eq 0) { Remove-Item -LiteralPath $SmokeRoot -Recurse -Force }
else { Write-Output "Smoke evidence and any recovery backups retained at $SmokeRoot" }
if ($Failed.Count -gt 0) { exit 1 }
