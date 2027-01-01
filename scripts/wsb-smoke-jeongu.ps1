[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$JeonGuInstallerPath,

    [Parameter(Mandatory = $true)]
    [string]$PreviousInstallerPath,

    # Defaults to the version stamped on the JeonGu installer.
    [string]$ExpectedVersion = "",

    # The highest id in JEONGU_MIGRATIONS for each build. The main database version can match on both.
    [int]$ExpectedPreviousDatabaseVersion = 4,

    [int]$ExpectedDatabaseVersion = 8,

    # The highest id in apps/server/src/persistence/Migrations.ts for each build. An older app refuses a newer one.
    [Parameter(Mandatory = $true)]
    [int]$ExpectedPreviousMainDatabaseVersion,

    [Parameter(Mandatory = $true)]
    [int]$ExpectedMainDatabaseVersion,

    [string]$T3InstallerPath = (Join-Path $env:USERPROFILE "Downloads\T3-Code-0.1.15-nightly.20261206.5799-x64.exe"),

    [string]$ReceiptPath = "",

    [int]$TimeoutSec = 600
)

$ErrorActionPreference = "Stop"

$wsbExe = Join-Path $env:WINDIR "System32\WindowsSandbox.exe"
if (-not (Test-Path $wsbExe)) {
    throw "WindowsSandbox.exe not found at $wsbExe"
}

$jeonguExeResolved = (Resolve-Path $JeonGuInstallerPath).Path
$t3ExeResolved = (Resolve-Path $T3InstallerPath).Path
$jeonguFile = Split-Path -Leaf $jeonguExeResolved
$t3File = Split-Path -Leaf $t3ExeResolved
$previousExeResolved = (Resolve-Path $PreviousInstallerPath).Path
$previousFile = "previous-$(Split-Path -Leaf $previousExeResolved)"
$previousVersion = "$((Get-Item -LiteralPath $previousExeResolved).VersionInfo.ProductVersion)".Trim()
if (-not $ExpectedVersion) {
    $ExpectedVersion = "$((Get-Item -LiteralPath $jeonguExeResolved).VersionInfo.ProductVersion)".Trim()
}
if (-not $previousVersion -or -not $ExpectedVersion) {
    throw "An installer has no product version to test against."
}

$runId = [Guid]::NewGuid().ToString("N").Substring(0, 10)
$stageRoot = Join-Path $env:TEMP "jeongu-wsb-$runId"
$inDir = Join-Path $stageRoot "in"
$installersDir = Join-Path $stageRoot "installers"
$outDir = Join-Path $stageRoot "out"
New-Item -ItemType Directory -Force -Path $inDir, $installersDir, $outDir | Out-Null
Copy-Item -LiteralPath $t3ExeResolved -Destination (Join-Path $installersDir $t3File)
Copy-Item -LiteralPath $jeonguExeResolved -Destination (Join-Path $installersDir $jeonguFile)
Copy-Item -LiteralPath $previousExeResolved -Destination (Join-Path $installersDir $previousFile)

Copy-Item -LiteralPath (Join-Path $PSScriptRoot "jeongu-update.ps1") -Destination $inDir

$sandboxScript = @'
$ErrorActionPreference = "Stop"
# Everything below installs, deletes and shuts down. Windows keeps this account disabled outside the Sandbox.
$guestHome = "C:\Users\WDAGUtilityAccount"
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($account -notlike "*\WDAGUtilityAccount" -or $env:USERPROFILE -ine $guestHome) {
    throw "Refusing to run outside Windows Sandbox (account $account)."
}
$jgHome = "$guestHome\.jeongu"
$jgAppData = "$guestHome\AppData\Roaming\jeongu"
$jgInstallDir = "$guestHome\AppData\Local\Programs\jeongu"
$jgExePath = "$jgInstallDir\JeonGu.exe"
$jgRuntimePath = "$jgHome\userdata\server-runtime.json"

$cfg = Get-Content "C:\wsb-in\config.json" -Raw | ConvertFrom-Json
$outPath = "C:\wsb-out\receipt.txt"
$lines = New-Object System.Collections.Generic.List[string]
$failures = New-Object System.Collections.Generic.List[string]

function Add-Line([string]$k, [object]$v) {
    $lines.Add("$k=$v")
}

function Assert-True([string]$name, [bool]$cond, [string]$detail = "") {
    Add-Line "CHECK_$name" $cond
    if (-not $cond) {
        $failures.Add("${name}: $detail")
    }
}

function Get-FileSha256([string]$p) {
    if (-not (Test-Path $p)) { return "MISSING" }
    return (Get-FileHash -Path $p -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-TextSha256([string]$s) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($s)
        return ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace "-", "").ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Get-UserPathRaw {
    try {
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $false)
        if ($null -eq $key) { return "" }
        try {
            $val = $key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            if ($null -eq $val) { return "" }
            return [string]$val
        } finally {
            $key.Dispose()
        }
    } catch {
        return ""
    }
}

function Find-UninstallEntry([string]$namePattern) {
    $root = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall"
    if (-not (Test-Path $root)) { return $null }
    foreach ($sub in (Get-ChildItem $root -ErrorAction SilentlyContinue)) {
        $props = Get-ItemProperty $sub.PSPath -ErrorAction SilentlyContinue
        if ($props.DisplayName -and ($props.DisplayName -like $namePattern)) {
            return [PSCustomObject]@{
                PSPath = $sub.PSPath
                KeyName = $sub.PSChildName
                DisplayName = [string]$props.DisplayName
                UninstallString = [string]$props.UninstallString
                InstallLocation = [string]$props.InstallLocation
            }
        }
    }
    return $null
}

function Get-UninstallSnapshotHash([string]$psPath) {
    if (-not $psPath -or -not (Test-Path $psPath)) { return "MISSING" }
    $props = Get-ItemProperty $psPath
    $pairs = $props.PSObject.Properties |
        Where-Object { $_.Name -notlike "PS*" } |
        Sort-Object Name |
        ForEach-Object { "$($_.Name)=$($_.Value)" }
    return Get-TextSha256 ($pairs -join "`n")
}

function Get-ProcsInDir([string]$dirPath) {
    $norm = $dirPath.TrimEnd('\').ToLowerInvariant()
    return @(Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -and ($_.ExecutablePath.ToLowerInvariant().StartsWith("$norm\"))
    })
}

function Stop-JeonGu {
    foreach ($proc in (Get-ProcsInDir $jgInstallDir)) {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    }
    $stopDeadline = (Get-Date).AddSeconds(15)
    # Without @(), one remaining process has no Count in Windows PowerShell and reads as stopped.
    while ((Get-Date) -lt $stopDeadline -and @(Get-ProcsInDir $jgInstallDir).Count -gt 0) {
        Start-Sleep -Milliseconds 400
    }
    return @(Get-ProcsInDir $jgInstallDir).Count
}

function Install-AndStartJeonGu([string]$name, [string]$installer) {
    $install = Start-Process -FilePath $installer -ArgumentList "/S" -PassThru -Wait
    Assert-True "${name}_INSTALL_OK" ($install.ExitCode -eq 0) "exit=$($install.ExitCode)"
    Start-Process -FilePath $jgExePath
}

# server-runtime.json outlives a killed server, so the process it names must be running from JeonGu's folder.
function Assert-JeonGuServer([string]$name, [string]$expectedVersion) {
    $answer = $null
    $why = ""
    $deadline = (Get-Date).AddSeconds(60)
    while ($null -eq $answer -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 750
        try {
            $state = Get-Content -LiteralPath $jgRuntimePath -Raw | ConvertFrom-Json
            if (@(Get-ProcsInDir $jgInstallDir | ForEach-Object { $_.ProcessId }) -notcontains $state.pid) {
                throw "server process $($state.pid) is not running"
            }
            $answer = Invoke-RestMethod "$($state.origin)/.well-known/t3/environment" -UseBasicParsing -TimeoutSec 5
        } catch {
            $why = $_.Exception.Message
        }
    }
    Assert-True "${name}_SERVER_ANSWERS" ($null -ne $answer) "no answer within 60s: $why"
    if ($null -ne $answer) {
        Add-Line "${name}_VERSION" $answer.serverVersion
        Add-Line "${name}_ENVIRONMENT_ID" $answer.environmentId
        Assert-True "${name}_VERSION_OK" ($answer.serverVersion -ceq $expectedVersion) "expected=$expectedVersion got=$($answer.serverVersion)"
    }
    return $answer
}

function Assert-JeonGuDatabase([string]$name, [int]$expectedVersion, [int]$expectedMainVersion) {
    $js = "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1], { readOnly: true, timeout: 5000 });" +
        "console.log(db.prepare('SELECT max(id) AS v FROM jeongu_migrations').get().v + ' ' + db.prepare('SELECT max(migration_id) AS v FROM effect_sql_migrations').get().v + ' ' + db.prepare('PRAGMA integrity_check(1)').get().integrity_check)"
    $start = New-Object System.Diagnostics.ProcessStartInfo $jgExePath, "--no-warnings -e `"$js`" `"$jgHome\userdata\statev2.sqlite`""
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    # Set on this child only: JeonGu itself would start as plain Node if it inherited this.
    $start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1"
    $node = [System.Diagnostics.Process]::Start($start)
    $version, $mainVersion, $integrity = $node.StandardOutput.ReadToEnd().Trim() -split " ", 3
    $nodeError = $node.StandardError.ReadToEnd().Trim() -replace "\s+", " "
    $node.WaitForExit()
    Add-Line "${name}_DATABASE_VERSION" $version
    Add-Line "${name}_MAIN_DATABASE_VERSION" $mainVersion
    Add-Line "${name}_DATABASE_INTEGRITY" $integrity
    Assert-True "${name}_DATABASE_VERSION_OK" ($version -ceq "$expectedVersion") "expected=$expectedVersion got=$version $nodeError"
    Assert-True "${name}_MAIN_DATABASE_VERSION_OK" ($mainVersion -ceq "$expectedMainVersion") "expected=$expectedMainVersion got=$mainVersion"
    Assert-True "${name}_DATABASE_INTEGRITY_OK" ($integrity -ceq "ok") "got=$integrity"
}

# The release script itself, against the guest's own profile, install and folders.
function Invoke-JeonGuUpdater([string]$name, [string[]]$extra) {
    $ErrorActionPreference = "Continue"
    $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\wsb-in\jeongu-update.ps1" `
        -ProfileDir $jgHome -InstallDir $jgInstallDir -BackupRoot "$guestHome\jeongu-backups" `
        -ArchiveRoot "$guestHome\jeongu-archive" @extra 2>&1 | Out-String
    $exit = $LASTEXITCODE
    foreach ($line in ($output -split "\r?\n")) {
        if ($line -match "^(WARNING|UPDATE_OK|ROLLBACK_OK|ROLLBACK_APP_VERSION|ROLLBACK_FILES)=") { Add-Line "${name}_SCRIPT" $line }
    }
    Assert-True "${name}_SCRIPT_OK" ($exit -eq 0) "exit=$exit $(($output -replace "\s+", " ").Trim())"
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class WsbShortcutAumid {
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public struct PROPERTYKEY { public Guid fmtid; public uint pid; }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public struct PROPVARIANT {
        public ushort vt; public ushort w1; public ushort w2; public ushort w3;
        public IntPtr p; public IntPtr p2;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IPropertyStore {
        int GetCount(out uint cProps);
        int GetAt(uint iProp, out PROPERTYKEY pkey);
        int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHGetPropertyStoreFromParsingName(
        string pszPath, IntPtr pbc, uint flags, ref Guid riid, out IPropertyStore ppv);

    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PROPVARIANT pvar);

    public static string ReadAumid(string lnkPath) {
        Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
        IPropertyStore store;
        int hr = SHGetPropertyStoreFromParsingName(lnkPath, IntPtr.Zero, 0, ref iid, out store);
        if (hr != 0 || store == null) return "ERR_HR_" + hr.ToString("X");
        try {
            PROPERTYKEY key = new PROPERTYKEY { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
            PROPVARIANT pv;
            hr = store.GetValue(ref key, out pv);
            if (hr != 0) return "ERR_GET_" + hr.ToString("X");
            try {
                return (pv.vt == 31 && pv.p != IntPtr.Zero) ? Marshal.PtrToStringUni(pv.p) : ("VT_" + pv.vt);
            } finally { PropVariantClear(ref pv); }
        } finally { Marshal.ReleaseComObject(store); }
    }
}
"@

try {
    Add-Line "SANDBOX_BOOT_OK" "true"
    Add-Line "WHOAMI" (& whoami.exe)
    Add-Line "OS_VER" (& cmd.exe /c ver).Trim()
    $hostVisible = Test-Path $cfg.HostUserProfile
    Add-Line "HOST_PROFILE_VISIBLE" $hostVisible
    Assert-True "HOST_PROFILE_HIDDEN" (-not $hostVisible) "Host profile visible inside sandbox"

    $t3Installer = Join-Path "C:\wsb-installers" $cfg.T3InstallerFile
    $jgInstaller = Join-Path "C:\wsb-installers" $cfg.JeonGuInstallerFile
    Add-Line "T3_INSTALLER_EXISTS" (Test-Path $t3Installer)
    Add-Line "JEONGU_INSTALLER_EXISTS" (Test-Path $jgInstaller)

    # 1. Silently install official T3 Code inside Sandbox
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $pT3Inst = Start-Process -FilePath $t3Installer -ArgumentList "/S" -PassThru -Wait
    $sw.Stop()
    Add-Line "T3_INSTALL_EXIT" $pT3Inst.ExitCode
    Add-Line "T3_INSTALL_SEC" ([math]::Round($sw.Elapsed.TotalSeconds, 2))
    Assert-True "T3_INSTALL_OK" ($pT3Inst.ExitCode -eq 0) "exit=$($pT3Inst.ExitCode)"

    $t3InstallDir = Join-Path $env:LOCALAPPDATA "Programs\t3code"
    $t3Exe = Get-ChildItem $t3InstallDir -Filter "T3 Code*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    Assert-True "T3_EXE_EXISTS" ($null -ne $t3Exe) "No T3 Code*.exe in $t3InstallDir"
    Add-Line "T3_INSTALL_DIR" $t3InstallDir
    Add-Line "T3_INSTALLED_EXE" ($t3Exe.FullName)

    $startMenu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
    $t3Lnk = Get-ChildItem $startMenu -Filter "T3 Code*.lnk" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    Assert-True "T3_LNK_EXISTS" ($null -ne $t3Lnk) "Missing T3 Start Menu shortcut"
    Add-Line "T3_LNK_PATH" ($t3Lnk.FullName)

    $t3Uninst = Find-UninstallEntry "T3 Code*"
    Assert-True "T3_UNINST_EXISTS" ($null -ne $t3Uninst) "Missing T3 Uninstall registry key"
    Add-Line "T3_UNINST_KEY" ($t3Uninst.KeyName)
    Add-Line "T3_UNINST_DISPLAY_NAME" ($t3Uninst.DisplayName)

    # Seed hashed sentinel files under %USERPROFILE%\.t3 and %APPDATA%\t3code-v2
    $dotT3Dir = Join-Path $env:USERPROFILE ".t3"
    $t3AppDataDir = Join-Path $env:APPDATA "t3code-v2"
    New-Item -ItemType Directory -Force -Path $dotT3Dir, $t3AppDataDir | Out-Null
    $t3DotSentinel = Join-Path $dotT3Dir "sentinel-t3.txt"
    $t3AppSentinel = Join-Path $t3AppDataDir "sentinel-t3-appdata.txt"
    Set-Content -Path $t3DotSentinel -Value "t3-dot-sentinel-20261217-jeongu-sidebyside" -NoNewline -Encoding UTF8
    Set-Content -Path $t3AppSentinel -Value "t3-appdata-sentinel-20261217-jeongu-sidebyside" -NoNewline -Encoding UTF8

    # Launch T3 Code and confirm alive
    $t3Proc = Start-Process -FilePath $t3Exe.FullName -PassThru
    $deadline = (Get-Date).AddSeconds(25)
    $t3Procs = @()
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 750
        $t3Procs = Get-ProcsInDir $t3InstallDir
        if ($t3Procs.Count -ge 2 -and (Test-Path (Join-Path $dotT3Dir "userdata"))) { break }
    }
    $t3AliveBefore = ($t3Procs.Count -gt 0)
    Add-Line "T3_LAUNCH_PID" $t3Proc.Id
    Add-Line "T3_ALIVE_BEFORE" $t3AliveBefore
    Add-Line "T3_PROC_COUNT_BEFORE" $t3Procs.Count
    Assert-True "T3_ALIVE_BEFORE_JEONGU" $t3AliveBefore "T3 Code not running before JeonGu install"

    # Verify or seed t3.cmd on Sandbox User PATH (per R2 note for cached 0.1.15 installer)
    $userPathBefore = Get-UserPathRaw
    $t3CmdCandidates = @(
        (Join-Path $dotT3Dir "bin\t3.cmd"),
        (Join-Path $dotT3Dir "userdata\bin\t3.cmd")
    )
    $t3CmdPath = $t3CmdCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    $t3PathSeeded = $false
    if (-not $t3CmdPath) {
        $t3BinDir = Join-Path $dotT3Dir "bin"
        New-Item -ItemType Directory -Force -Path $t3BinDir | Out-Null
        $t3CmdPath = Join-Path $t3BinDir "t3.cmd"
        Set-Content -Path $t3CmdPath -Value "@echo off`r`necho t3-sentinel-shim`r`n" -NoNewline -Encoding ASCII
        $t3PathSeeded = $true
    }
    $t3CmdDir = Split-Path -Parent $t3CmdPath
    $pathEntries = @($userPathBefore -split ';' | Where-Object { $_ -ne '' })
    if (-not ($pathEntries | Where-Object { $_.TrimEnd('\') -ieq $t3CmdDir.TrimEnd('\') })) {
        $newPath = if ([string]::IsNullOrEmpty($userPathBefore)) { $t3CmdDir } else { "$userPathBefore;$t3CmdDir" }
        [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
        $userPathBefore = Get-UserPathRaw
        $t3PathSeeded = $true
    }
    Add-Line "T3_PATH_SEEDED" $t3PathSeeded
    Add-Line "T3_CMD_PATH" $t3CmdPath

    # Snapshot all T3 hashes BEFORE JeonGu
    $t3DotHashBefore = Get-FileSha256 $t3DotSentinel
    $t3AppHashBefore = Get-FileSha256 $t3AppSentinel
    $t3LnkHashBefore = Get-FileSha256 $t3Lnk.FullName
    $t3UninstHashBefore = Get-UninstallSnapshotHash $t3Uninst.PSPath
    $t3CmdHashBefore = Get-FileSha256 $t3CmdPath
    $userPathHashBefore = Get-TextSha256 $userPathBefore
    Add-Line "T3_DOT_SENTINEL_SHA256_BEFORE" $t3DotHashBefore
    Add-Line "T3_APPDATA_SENTINEL_SHA256_BEFORE" $t3AppHashBefore
    Add-Line "T3_LNK_SHA256_BEFORE" $t3LnkHashBefore
    Add-Line "T3_UNINST_SHA256_BEFORE" $t3UninstHashBefore
    Add-Line "T3_CMD_SHA256_BEFORE" $t3CmdHashBefore
    Add-Line "USER_PATH_SHA256_BEFORE" $userPathHashBefore

    # 2. Silently install JeonGu while T3 stays alive
    $swJg = [System.Diagnostics.Stopwatch]::StartNew()
    $pJgInst = Start-Process -FilePath $jgInstaller -ArgumentList "/S" -PassThru -Wait
    $swJg.Stop()
    Add-Line "JEONGU_INSTALL_EXIT" $pJgInst.ExitCode
    Add-Line "JEONGU_INSTALL_SEC" ([math]::Round($swJg.Elapsed.TotalSeconds, 2))
    Assert-True "JEONGU_INSTALL_OK" ($pJgInst.ExitCode -eq 0) "exit=$($pJgInst.ExitCode)"

    Add-Line "JEONGU_INSTALL_DIR" $jgInstallDir
    Add-Line "JEONGU_INSTALLED_EXE" $jgExePath
    Assert-True "JEONGU_SEPARATE_DIR" ((Test-Path $jgExePath) -and ($jgInstallDir -ine $t3InstallDir)) "JeonGu.exe missing or collided with T3 dir"

    $jgLnkPath = Join-Path $startMenu "JeonGu.lnk"
    $jgLnkExists = Test-Path $jgLnkPath
    $jgAumid = if ($jgLnkExists) { [WsbShortcutAumid]::ReadAumid($jgLnkPath) } else { "MISSING" }
    Add-Line "JEONGU_LNK_PATH" $jgLnkPath
    Add-Line "JEONGU_LNK_EXISTS" $jgLnkExists
    Add-Line "JEONGU_LNK_AUMID" $jgAumid
    Assert-True "JEONGU_LNK_AUMID_OK" ($jgLnkExists -and $jgAumid -eq "com.junbunkim.jeongu") "aumid=$jgAumid"

    $jgUninst = Find-UninstallEntry "JeonGu*"
    Assert-True "JEONGU_UNINST_DISTINCT" (($null -ne $jgUninst) -and ($jgUninst.KeyName -ine $t3Uninst.KeyName)) "Missing or colliding JeonGu Uninstall key"
    Add-Line "JEONGU_UNINST_KEY" ($jgUninst.KeyName)
    Add-Line "JEONGU_UNINST_DISPLAY_NAME" ($jgUninst.DisplayName)

    # Launch JeonGu concurrently while T3 stays alive
    $jgProc = Start-Process -FilePath $jgExePath -PassThru
    $dotJgUserdata = "$jgHome\userdata"
    $jgDeadline = (Get-Date).AddSeconds(30)
    $jgProcs = @()
    while ((Get-Date) -lt $jgDeadline) {
        Start-Sleep -Milliseconds 750
        $jgProcs = Get-ProcsInDir $jgInstallDir
        if ($jgProcs.Count -ge 2 -and (Test-Path $dotJgUserdata) -and (Test-Path $jgAppData)) { break }
    }
    Start-Sleep -Seconds 2
    $t3ProcsConcurrent = Get-ProcsInDir $t3InstallDir
    $jgProcsConcurrent = Get-ProcsInDir $jgInstallDir
    $t3AliveConcurrent = ($t3ProcsConcurrent.Count -gt 0)
    $jgAliveConcurrent = ($jgProcsConcurrent.Count -gt 0)
    Add-Line "JEONGU_LAUNCH_PID" $jgProc.Id
    Add-Line "T3_ALIVE" $t3AliveConcurrent
    Add-Line "JEONGU_ALIVE" $jgAliveConcurrent
    Add-Line "CONCURRENT_T3_PROC_COUNT" $t3ProcsConcurrent.Count
    Add-Line "CONCURRENT_JEONGU_PROC_COUNT" $jgProcsConcurrent.Count
    Assert-True "CONCURRENT_BOTH_ALIVE" ($t3AliveConcurrent -and $jgAliveConcurrent) "t3=$t3AliveConcurrent jeongu=$jgAliveConcurrent"

    $jgDotExists = Test-Path $dotJgUserdata
    $jgAppExists = Test-Path $jgAppData
    Add-Line "JEONGU_DOT_USERDATA_EXISTS" $jgDotExists
    Add-Line "JEONGU_APPDATA_EXISTS" $jgAppExists
    if ($jgDotExists) {
        Add-Line "JEONGU_DOT_USERDATA_ITEMS" ((Get-ChildItem $dotJgUserdata -Name | Sort-Object) -join ",")
    }
    if ($jgAppExists) {
        Add-Line "JEONGU_APPDATA_ITEMS" ((Get-ChildItem $jgAppData -Name | Sort-Object) -join ",")
    }
    Assert-True "JEONGU_STATE_DIRS_CREATED" ($jgDotExists -and $jgAppExists) "dot=$jgDotExists appdata=$jgAppExists"
    $null = Assert-JeonGuServer "JEONGU" $cfg.ExpectedVersion

    # 3. Verify T3 byte-identical AFTER JeonGu install + concurrent launch
    $t3DotHashAfter = Get-FileSha256 $t3DotSentinel
    $t3AppHashAfter = Get-FileSha256 $t3AppSentinel
    $t3LnkHashAfter = Get-FileSha256 $t3Lnk.FullName
    $t3UninstHashAfter = Get-UninstallSnapshotHash $t3Uninst.PSPath
    $t3CmdHashAfter = Get-FileSha256 $t3CmdPath
    $userPathHashAfter = Get-TextSha256 (Get-UserPathRaw)
    $sameAfterLaunch = (
        $t3DotHashAfter -eq $t3DotHashBefore -and
        $t3AppHashAfter -eq $t3AppHashBefore -and
        $t3LnkHashAfter -eq $t3LnkHashBefore -and
        $t3UninstHashAfter -eq $t3UninstHashBefore -and
        $t3CmdHashAfter -eq $t3CmdHashBefore -and
        $userPathHashAfter -eq $userPathHashBefore
    )
    Add-Line "T3_BYTE_IDENTICAL_AFTER_LAUNCH" $sameAfterLaunch
    Assert-True "T3_INTACT_AFTER_LAUNCH" $sameAfterLaunch "dot=$($t3DotHashAfter -eq $t3DotHashBefore) app=$($t3AppHashAfter -eq $t3AppHashBefore) lnk=$($t3LnkHashAfter -eq $t3LnkHashBefore) uninst=$($t3UninstHashAfter -eq $t3UninstHashBefore) cmd=$($t3CmdHashAfter -eq $t3CmdHashBefore) path=$($userPathHashAfter -eq $userPathHashBefore)"

    # 4. Stop JeonGu ONLY, uninstall JeonGu /S, and re-verify T3
    Add-Line "JEONGU_POST_STOP_PROC_COUNT" (Stop-JeonGu)

    $jgUninstaller = Join-Path $jgInstallDir "Uninstall JeonGu.exe"
    $swUn = [System.Diagnostics.Stopwatch]::StartNew()
    $pJgUn = Start-Process -FilePath $jgUninstaller -ArgumentList "/S" -PassThru -Wait
    $unDeadline = (Get-Date).AddSeconds(25)
    while ((Get-Date) -lt $unDeadline) {
        if (-not (Test-Path $jgInstallDir) -and -not (Test-Path $jgUninst.PSPath)) { break }
        Start-Sleep -Milliseconds 500
    }
    $swUn.Stop()
    Add-Line "JEONGU_UNINSTALL_EXIT" $pJgUn.ExitCode
    Add-Line "JEONGU_UNINSTALL_SEC" ([math]::Round($swUn.Elapsed.TotalSeconds, 2))
    $jgDirAfterUn = Test-Path $jgInstallDir
    $jgUninstAfterUn = Test-Path $jgUninst.PSPath
    Add-Line "POST_UNINSTALL_JEONGU_DIR_EXISTS" $jgDirAfterUn
    Add-Line "POST_UNINSTALL_JEONGU_UNINST_EXISTS" $jgUninstAfterUn
    Assert-True "JEONGU_UNINSTALLED_CLEANLY" ($pJgUn.ExitCode -eq 0 -and (-not $jgDirAfterUn) -and (-not $jgUninstAfterUn)) "exit=$($pJgUn.ExitCode) dir=$jgDirAfterUn reg=$jgUninstAfterUn"

    $t3ProcsAfterUn = Get-ProcsInDir $t3InstallDir
    Add-Line "T3_ALIVE_AFTER_JEONGU_UNINSTALL" ($t3ProcsAfterUn.Count -gt 0)
    $t3ExeStillExists = Test-Path $t3Exe.FullName
    $t3DotHashFinal = Get-FileSha256 $t3DotSentinel
    $t3AppHashFinal = Get-FileSha256 $t3AppSentinel
    $t3LnkHashFinal = Get-FileSha256 $t3Lnk.FullName
    $t3UninstHashFinal = Get-UninstallSnapshotHash $t3Uninst.PSPath
    $t3CmdHashFinal = Get-FileSha256 $t3CmdPath
    $userPathHashFinal = Get-TextSha256 (Get-UserPathRaw)
    $sameAfterUninstall = (
        $t3ExeStillExists -and
        $t3DotHashFinal -eq $t3DotHashBefore -and
        $t3AppHashFinal -eq $t3AppHashBefore -and
        $t3LnkHashFinal -eq $t3LnkHashBefore -and
        $t3UninstHashFinal -eq $t3UninstHashBefore -and
        $t3CmdHashFinal -eq $t3CmdHashBefore -and
        $userPathHashFinal -eq $userPathHashBefore
    )
    Add-Line "T3_BYTE_IDENTICAL_AFTER_UNINSTALL" $sameAfterUninstall
    Assert-True "T3_INTACT_AFTER_UNINSTALL" $sameAfterUninstall "exe=$t3ExeStillExists dot=$($t3DotHashFinal -eq $t3DotHashBefore) app=$($t3AppHashFinal -eq $t3AppHashBefore) lnk=$($t3LnkHashFinal -eq $t3LnkHashBefore) uninst=$($t3UninstHashFinal -eq $t3UninstHashBefore) cmd=$($t3CmdHashFinal -eq $t3CmdHashBefore) path=$($userPathHashFinal -eq $userPathHashBefore)"

    # 5. Stop T3 cleanly
    foreach ($proc in (Get-ProcsInDir $t3InstallDir)) {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 1
    Add-Line "T3_POST_STOP_PROC_COUNT" (Get-ProcsInDir $t3InstallDir).Count

    # 6. Update the previous JeonGu in place, then roll back, with the script and installers a release uses.
    # Uninstalling left its data behind, so clear that first.
    foreach ($dir in $jgHome, $jgAppData) {
        if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
    }
    $release = "$guestHome\jeongu-release"
    New-Item -ItemType Directory -Force -Path $release, "$guestHome\jeongu-archive" | Out-Null
    $newInstaller = Join-Path $release $cfg.JeonGuInstallerFile
    Copy-Item -LiteralPath $jgInstaller -Destination $newInstaller
    Copy-Item -LiteralPath (Join-Path "C:\wsb-installers" $cfg.PreviousInstallerFile) -Destination (Join-Path $release $cfg.PreviousInstallerName)
    # The updater wants a receipt for this file. The one this run produces does not exist yet.
    $guestReceipt = Join-Path $release "receipt.txt"
    Set-Content -Path $guestReceipt -Value "JEONGU_INSTALLER_SHA256=$(Get-FileSha256 $newInstaller)`r`nOVERALL_PASS=True`r`nWSB_CLEAN_EXIT=True"

    Install-AndStartJeonGu "PREVIOUS" (Join-Path $release $cfg.PreviousInstallerName)
    $previous = Assert-JeonGuServer "PREVIOUS" $cfg.PreviousVersion
    Assert-JeonGuDatabase "PREVIOUS" $cfg.ExpectedPreviousDatabaseVersion $cfg.ExpectedPreviousMainDatabaseVersion
    $stillRunning = Stop-JeonGu
    Assert-True "PREVIOUS_STOPPED" ($stillRunning -eq 0) "$stillRunning processes left"
    if (Test-Path -LiteralPath $jgRuntimePath) { Remove-Item -LiteralPath $jgRuntimePath -Force }

    $stamp = "20260101T000000Z"
    Invoke-JeonGuUpdater "UPGRADED" @("-ReleaseDir", $release, "-InstallerPath", $newInstaller, "-ReceiptPath", $guestReceipt, "-RunStamp", $stamp)
    Start-Process -FilePath $jgExePath
    $upgraded = Assert-JeonGuServer "UPGRADED" $cfg.ExpectedVersion
    Assert-True "UPGRADE_KEEPS_ENVIRONMENT" ($previous.environmentId -and $previous.environmentId -ceq $upgraded.environmentId) "before=$($previous.environmentId) after=$($upgraded.environmentId)"
    Assert-JeonGuDatabase "UPGRADED" $cfg.ExpectedDatabaseVersion $cfg.ExpectedMainDatabaseVersion
    $stillRunning = Stop-JeonGu
    Assert-True "UPGRADED_STOPPED" ($stillRunning -eq 0) "$stillRunning processes left"
    if (Test-Path -LiteralPath $jgRuntimePath) { Remove-Item -LiteralPath $jgRuntimePath -Force }

    Invoke-JeonGuUpdater "ROLLED_BACK" @("-Rollback", "$guestHome\jeongu-backups\jeongu-backup-$stamp", "-RunStamp", "20260101T010000Z")
    Start-Process -FilePath $jgExePath
    $rolledBack = Assert-JeonGuServer "ROLLED_BACK" $cfg.PreviousVersion
    Assert-True "ROLLBACK_KEEPS_ENVIRONMENT" ($previous.environmentId -and $previous.environmentId -ceq $rolledBack.environmentId) "before=$($previous.environmentId) after=$($rolledBack.environmentId)"
    Assert-JeonGuDatabase "ROLLED_BACK" $cfg.ExpectedPreviousDatabaseVersion $cfg.ExpectedPreviousMainDatabaseVersion
} catch {
    $failures.Add("EXCEPTION: $($_.Exception.Message)")
    Add-Line "EXCEPTION" $_.Exception.Message
}

$overallPass = ($failures.Count -eq 0)
Add-Line "OVERALL_PASS" $overallPass
if ($failures.Count -gt 0) {
    Add-Line "FAILURES" ($failures -join " | ")
}
Add-Line "DONE" "true"
Set-Content -Path $outPath -Value ($lines -join "`r`n") -Encoding UTF8
Start-Process -FilePath "shutdown.exe" -ArgumentList "/s /t 1 /f" -WindowStyle Hidden
'@

try {
    $config = @{
        HostUserProfile = $env:USERPROFILE
        T3InstallerFile = $t3File
        JeonGuInstallerFile = $jeonguFile
        PreviousInstallerFile = $previousFile
        PreviousInstallerName = Split-Path -Leaf $previousExeResolved
        PreviousVersion = $previousVersion
        ExpectedVersion = $ExpectedVersion
        ExpectedPreviousDatabaseVersion = $ExpectedPreviousDatabaseVersion
        ExpectedDatabaseVersion = $ExpectedDatabaseVersion
        ExpectedPreviousMainDatabaseVersion = $ExpectedPreviousMainDatabaseVersion
        ExpectedMainDatabaseVersion = $ExpectedMainDatabaseVersion
    } | ConvertTo-Json
    Set-Content -Path (Join-Path $inDir "config.json") -Value $config -Encoding UTF8
    Set-Content -Path (Join-Path $inDir "run-smoke.ps1") -Value $sandboxScript -Encoding UTF8

    $escapeXml = { param([string]$s) [System.Security.SecurityElement]::Escape($s) }
    $wsbXml = @"
<Configuration>
  <VGpu>Disable</VGpu>
  <Networking>Disable</Networking>
  <AudioInput>Disable</AudioInput>
  <VideoInput>Disable</VideoInput>
  <ProtectedClient>Enable</ProtectedClient>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MappedFolders>
    <MappedFolder>
      <HostFolder>$(& $escapeXml $inDir)</HostFolder>
      <SandboxFolder>C:\wsb-in</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>$(& $escapeXml $installersDir)</HostFolder>
      <SandboxFolder>C:\wsb-installers</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>$(& $escapeXml $outDir)</HostFolder>
      <SandboxFolder>C:\wsb-out</SandboxFolder>
      <ReadOnly>false</ReadOnly>
    </MappedFolder>
  </MappedFolders>
  <LogonCommand>
    <Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\wsb-in\run-smoke.ps1</Command>
  </LogonCommand>
</Configuration>
"@
    $wsbFile = Join-Path $stageRoot "jeongu-sidebyside.wsb"
    Set-Content -Path $wsbFile -Value $wsbXml -Encoding UTF8

    $receiptFile = Join-Path $outDir "receipt.txt"
    $totalSw = [System.Diagnostics.Stopwatch]::StartNew()
    $wsbProc = Start-Process -FilePath $wsbExe -ArgumentList "`"$wsbFile`"" -PassThru

    $receiptReadySec = $null
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if ($null -eq $receiptReadySec -and (Test-Path $receiptFile)) {
            $raw = Get-Content $receiptFile -Raw -ErrorAction SilentlyContinue
            if ($raw -match "DONE=true") {
                $receiptReadySec = [math]::Round($totalSw.Elapsed.TotalSeconds, 2)
            }
        }
        $remainingWsb = @(Get-Process -Name "WindowsSandbox*" -ErrorAction SilentlyContinue)
        if ($null -ne $receiptReadySec -and $remainingWsb.Count -eq 0) {
            break
        }
        Start-Sleep -Seconds 1
    }
    $totalSw.Stop()

    $remainingAfter = @(Get-Process -Name "WindowsSandbox*" -ErrorAction SilentlyContinue)
    $wsbCleanExit = ($remainingAfter.Count -eq 0)
    $receiptFound = Test-Path $receiptFile
    $receiptLines = New-Object System.Collections.Generic.List[string]
    $receiptLines.Add("JeonGu v0 True Side-by-Side Windows Sandbox Smoke Receipt")
    $receiptLines.Add("RecordedUTC=$((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))")
    $receiptLines.Add("T3_INSTALLER=$t3ExeResolved")
    $receiptLines.Add("T3_INSTALLER_SHA256=$((Get-FileHash $t3ExeResolved -Algorithm SHA256).Hash.ToLowerInvariant())")
    $receiptLines.Add("JEONGU_INSTALLER=$jeonguExeResolved")
    $receiptLines.Add("JEONGU_INSTALLER_SHA256=$((Get-FileHash $jeonguExeResolved -Algorithm SHA256).Hash.ToLowerInvariant())")
    $receiptLines.Add("PREVIOUS_INSTALLER=$previousExeResolved")
    $receiptLines.Add("PREVIOUS_INSTALLER_SHA256=$((Get-FileHash $previousExeResolved -Algorithm SHA256).Hash.ToLowerInvariant())")
    $receiptLines.Add("EXPECTED_UPGRADE=$previousVersion (database $ExpectedPreviousMainDatabaseVersion/$ExpectedPreviousDatabaseVersion) -> $ExpectedVersion (database $ExpectedMainDatabaseVersion/$ExpectedDatabaseVersion)")
    $receiptLines.Add("WSB_RECEIPT_FOUND=$receiptFound")
    $receiptLines.Add("WSB_BOOT_TO_RECEIPT_SEC=$receiptReadySec")
    if ($receiptFound) {
        foreach ($ln in (Get-Content $receiptFile)) {
            $receiptLines.Add($ln)
        }
    }
    $receiptLines.Add("WSB_CLEAN_EXIT=$wsbCleanExit")
    $receiptLines.Add("WSB_LEFTOVER_PROCESSES=$($remainingAfter.Count)")
    $receiptLines.Add("WSB_TOTAL_SEC=$([math]::Round($totalSw.Elapsed.TotalSeconds, 2))")

    $fullReceipt = $receiptLines -join "`r`n"
    if ($ReceiptPath) {
        $parent = Split-Path -Parent $ReceiptPath
        if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
        Set-Content -Path $ReceiptPath -Value $fullReceipt -Encoding UTF8
    }
    Write-Output $fullReceipt

    $overallOk = ($receiptFound -and ($fullReceipt -match "(?m)^OVERALL_PASS=True\r?$") -and $wsbCleanExit)
    if (-not $overallOk) {
        exit 1
    }
    exit 0
} finally {
    if (Test-Path $stageRoot) {
        Remove-Item -Recurse -Force $stageRoot -ErrorAction SilentlyContinue
    }
}
