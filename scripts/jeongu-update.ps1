[CmdletBinding(SupportsShouldProcess = $true, DefaultParameterSetName = 'Update')]
param(
    [Parameter(ParameterSetName = 'Update')][string]$InstallerPath = '',
    [Parameter(ParameterSetName = 'Update')][Parameter(ParameterSetName = 'Rollback')][string]$ReceiptPath = '',
    [Parameter(ParameterSetName = 'Update')][string]$PreviousInstallerPath = '',
    [Parameter(ParameterSetName = 'Update')][Parameter(ParameterSetName = 'Rollback')][string]$ReceiptDir = '',
    [Parameter(Mandatory = $true, ParameterSetName = 'Rollback')][string]$Rollback,
    [Parameter(ParameterSetName = 'Rollback')][string]$RollbackInstallerPath = '',
    [Parameter(Mandatory = $true, ParameterSetName = 'Retention')][switch]$ArchiveOnly,
    [string]$ProfileDir = (Join-Path $env:USERPROFILE '.jeongu'),
    [string]$BackupRoot = (Join-Path $env:LOCALAPPDATA 'jeongu-profile-backups'),
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\jeongu'),
    [string]$ReleaseDir = '',
    [string]$ArchiveRoot = (Join-Path $env:USERPROFILE 'Documents\UNIFIED AI DOCUMENTS\T3 Tooling Archive'),
    [ValidateRange(2, 100)][int]$KeepLast = 2,
    [ValidatePattern('^$|^[A-Za-z0-9._-]+$')][string]$RunStamp = '',
    [string]$InstallerRunner = '',
    [switch]$DryRun
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
if (-not $ReleaseDir) { $ReleaseDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'release' }
if (-not $ReceiptDir) { $ReceiptDir = Join-Path $env:USERPROFILE 'Documents\UNIFIED AI DOCUMENTS\T3-memory\research_notes\jeongu-m2b-20261218' }
$isDryRun = [bool]$DryRun -or [bool]$WhatIfPreference
$WhatIfPreference = $false
$nowUtc = [DateTime]::UtcNow
if (-not $RunStamp) { $RunStamp = $nowUtc.ToString('yyyyMMddTHHmmssZ') }
$datePrefix = if ($RunStamp -match '^(\d{4})(\d{2})(\d{2})T') { "$($Matches[1])-$($Matches[2])-$($Matches[3])" } else { $nowUtc.ToString('yyyy-MM-dd') }
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$excludedDirs = @('secrets', 'clerk', 'providers', 'logs', 'caches', 'scratch', 'worktrees', 'server-browser', 'acp', 'tools', 'bin')
$script:logLines = New-Object System.Collections.Generic.List[string]
$script:logReady = $false
$script:logPath = ''

function Add-Log([string]$Line) { $script:logLines.Add($Line) }
function Save-RunLog() {
    if (-not $script:logReady -or -not $script:logPath) { return }
    $dir = Split-Path -Parent $script:logPath
    if (Test-Reparse $dir) { return }
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    if (Test-Reparse $script:logPath) { return }
    [IO.File]::WriteAllText($script:logPath, (($script:logLines -join "`r`n") + "`r`n"), $utf8NoBom)
}
function Write-Out([string]$Line) { Add-Log $Line; Write-Output $Line }
function Stop-Fail([string]$Message) {
    Add-Log "ERROR: $Message"
    Save-RunLog
    if ($script:logReady) { Write-Output "LOG_FILE=$($script:logPath)" }
    $ErrorActionPreference = 'Continue'
    Write-Error $Message
    exit 1
}
trap {
    $msg = if ($_.Exception -and $_.Exception.Message) { $_.Exception.Message } else { [string]$_ }
    Add-Log "UNEXPECTED_ERROR: $msg"
    Save-RunLog
    if ($script:logReady) { Write-Output "LOG_FILE=$($script:logPath)" }
    $ErrorActionPreference = 'Continue'
    Write-Error "Unexpected error: $msg"
    exit 1
}
function Get-NormPath([string]$Path) { [IO.Path]::GetFullPath($Path).TrimEnd('\', '/') }
function Test-UnderPath([string]$Candidate, [string]$Ancestor) {
    $c = (Get-NormPath $Candidate).ToLowerInvariant(); $a = (Get-NormPath $Ancestor).ToLowerInvariant()
    ($c -eq $a) -or $c.StartsWith("$a\")
}
function Test-Reparse([string]$Path) { (Test-Path -LiteralPath $Path) -and (([int][IO.File]::GetAttributes($Path) -band 0x400) -ne 0) }
function Test-ReparseInPath([string]$Root, [string]$Target) {
    $cur = Get-NormPath $Target
    while ($cur -and (Test-UnderPath $cur $Root)) {
        if (Test-Reparse $cur) { return $true }
        $cur = [IO.Path]::GetDirectoryName($cur)
    }
    return $false
}
function Get-Sha256Lower([string]$Path) {
    $sha = [Security.Cryptography.SHA256]::Create(); $stream = [IO.File]::OpenRead($Path)
    try { ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant() }
    finally { $stream.Dispose(); $sha.Dispose() }
}
function Write-JsonAtomic([string]$Path, [object]$Data) {
    $tmp = "$Path.tmp"
    if ((Test-Path -LiteralPath $Path) -or (Test-Path -LiteralPath $tmp)) { Stop-Fail "Refusing to overwrite existing file: $Path" }
    [IO.File]::WriteAllText($tmp, (($Data | ConvertTo-Json -Depth 8) + "`n"), $utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $Path
}
function Copy-Verified([string]$Src, [string]$Dst, [string]$ExpectedSha, [int64]$ExpectedBytes) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Dst) | Out-Null
    Copy-Item -LiteralPath $Src -Destination $Dst -Force
    if ((Get-Sha256Lower $Dst) -ine $ExpectedSha -or [int64](Get-Item -LiteralPath $Dst -Force).Length -ne $ExpectedBytes) {
        Stop-Fail "Post-copy SHA-256/size verification failed: $Dst"
    }
}
function Assert-ArchiveReady([string]$Root, [string]$BatchDir) {
    if (-not (Test-Path -LiteralPath $Root -PathType Container)) { Stop-Fail "Archive root unavailable: $Root" }
    if (Test-Path -LiteralPath $BatchDir) { Stop-Fail "Archive destination already exists: $BatchDir" }
}
function Assert-SafeTargets([string[]]$Paths, [string]$ProfDir, [string]$BkpRoot, [string]$ArchRoot) {
    $liveT3 = (Get-NormPath (Join-Path $env:USERPROFILE '.t3')).ToLowerInvariant()
    $forbidden = @((Join-Path $liveT3 'userdata'), (Join-Path $liveT3 'bin'), (Join-Path $env:APPDATA 't3code-v2'), (Join-Path $env:LOCALAPPDATA 'Programs\t3code'))
    foreach ($p in $Paths) {
        if ((Get-NormPath $p).ToLowerInvariant() -eq $liveT3) { Stop-Fail "Refusing to target live T3 path: $p" }
        foreach ($f in $forbidden) { if (Test-UnderPath $p $f) { Stop-Fail "Refusing to target live T3 path: $p" } }
    }
    if ((Test-UnderPath $BkpRoot $ProfDir) -or (Test-UnderPath $ArchRoot $ProfDir)) {
        Stop-Fail "BackupRoot/ArchiveRoot must not be inside ProfileDir ($ProfDir)."
    }
}
function Assert-JeonGuNotRunning([string]$InstDir) {
    $prefix = (Get-NormPath $InstDir).ToLowerInvariant() + '\'
    $procs = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($prefix) })
    if ($procs.Count -gt 0) {
        Stop-Fail "JeonGu is running ($(($procs | ForEach-Object { "PID=$($_.ProcessId)" }) -join ', ')). Close JeonGu cleanly first."
    }
}
function Get-ReleaseSortKey([IO.FileInfo]$File) {
    if ($File.Name -match '^JeonGu-(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)(?:\.(\d+))?-') {
        $p = if ($Matches[6]) { [int]$Matches[6] } else { 0 }
        return ('1-{0:D5}-{1:D5}-{2:D5}-{3}-{4:D8}-{5:D5}-{6}' -f [int]$Matches[1], [int]$Matches[2], [int]$Matches[3], $Matches[4], [int]$Matches[5], $p, $File.Name.ToLowerInvariant())
    }
    return ('0-{0}-{1}' -f $File.LastWriteTimeUtc.ToString('yyyyMMddHHmmssfffffff'), $File.Name.ToLowerInvariant())
}
function Read-ReceiptMap([string]$RecPath) {
    $map = @{}
    foreach ($line in @(Get-Content -LiteralPath $RecPath)) { if ($line -match '^([A-Z0-9_]+)=(.*)$') { $map[$Matches[1]] = $Matches[2].Trim() } }
    return $map
}
function Assert-InstallerReady([string]$ExePath) {
    if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { Stop-Fail "Installer not found: $ExePath" }
    if ((Split-Path -Leaf $ExePath) -notlike 'JeonGu-*.exe') { Stop-Fail "Installer filename must match JeonGu-*.exe: $ExePath" }
    if (Test-Reparse $ExePath) { Stop-Fail "Refusing reparse point installer: $ExePath" }
    return (Get-Sha256Lower $ExePath)
}
function Get-InstalledVersion([string]$InstDir) {
    $exe = Join-Path $InstDir 'JeonGu.exe'
    if (Test-Path -LiteralPath $exe -PathType Leaf) { return [string](Get-Item -LiteralPath $exe).VersionInfo.FileVersion }
    return ''
}
# Hashes an installer after checking that its name is the one built for $Version.
function Assert-InstallerFor([string]$ExePath, [string]$Version) {
    $sha = Assert-InstallerReady $ExePath
    if ((Split-Path -Leaf $ExePath) -ine "JeonGu-$Version-x64.exe") { Stop-Fail "Wrong installer (expected JeonGu-$Version-x64.exe): $ExePath" }
    return $sha
}
# Release cuts keep their installer one folder down, as in release/6774.6.
function Find-ReleaseInstaller([string]$RelDir, [string]$Version) {
    if (-not $Version -or -not (Test-Path -LiteralPath $RelDir -PathType Container) -or (Test-Reparse $RelDir)) { return '' }
    $dirs = @($RelDir) + @(Get-ChildItem -LiteralPath $RelDir -Directory | Sort-Object Name | ForEach-Object { $_.FullName })
    foreach ($dir in $dirs) {
        $exe = Join-Path $dir "JeonGu-$Version-x64.exe"
        if (-not (Test-Reparse $dir) -and (Test-Path -LiteralPath $exe -PathType Leaf) -and -not (Test-Reparse $exe)) { return $exe }
    }
    return ''
}
function Invoke-Installer([string]$ExePath) {
    if (-not $InstallerRunner) { return [int](Start-Process -FilePath $ExePath -ArgumentList '/S' -Wait -PassThru).ExitCode }
    if (-not (Test-Path -LiteralPath $InstallerRunner -PathType Leaf)) { Stop-Fail "InstallerRunner not found: $InstallerRunner" }
    $global:LASTEXITCODE = 0
    & $InstallerRunner $ExePath $InstallDir | Out-Host
    if ($null -eq $LASTEXITCODE) { return 0 } else { return [int]$LASTEXITCODE }
}
function Find-WsbReceipt([string]$ExePath, [string]$ActualSha, [string]$RecDir) {
    if (-not $RecDir -or -not (Test-Path -LiteralPath $RecDir -PathType Container)) {
        Stop-Fail "WSB receipt directory not found: $RecDir. Pass -ReceiptPath explicitly."
    }
    if (Test-Reparse $RecDir) { Stop-Fail "Refusing reparse point ReceiptDir: $RecDir" }
    $candidates = @(Get-ChildItem -LiteralPath $RecDir -File -Filter 'WSB-SMOKE-RECEIPT-*.txt' | Sort-Object @{ Expression = 'LastWriteTimeUtc'; Descending = $true }, @{ Expression = 'Name'; Descending = $true })
    foreach ($c in $candidates) {
        if (Test-Reparse $c.FullName) { continue }
        $map = Read-ReceiptMap $c.FullName
        if ($map['OVERALL_PASS'] -eq 'True' -and $map['WSB_CLEAN_EXIT'] -eq 'True' -and ([string]$map['JEONGU_INSTALLER_SHA256']) -match '^[0-9a-fA-F]{64}$' -and ([string]$map['JEONGU_INSTALLER_SHA256']) -ieq $ActualSha) {
            return $c.FullName
        }
    }
    Stop-Fail "No passing WSB verification receipt matching $(Split-Path -Leaf $ExePath) (SHA-256 $ActualSha) found in $RecDir. Pass -ReceiptPath explicitly."
}
function Verify-WsbReceipt([string]$ExePath, [string]$RecPath, [string]$ActualSha = '') {
    if (-not $ActualSha) { $ActualSha = Assert-InstallerReady $ExePath }
    if (-not $RecPath -or -not (Test-Path -LiteralPath $RecPath -PathType Leaf)) { Stop-Fail "WSB verification receipt not found: $RecPath" }
    if (Test-Reparse $RecPath) { Stop-Fail "Refusing reparse point receipt: $RecPath" }
    $map = Read-ReceiptMap $RecPath
    if ($map['OVERALL_PASS'] -ne 'True') { Stop-Fail "WSB receipt failed (expected OVERALL_PASS=True): $RecPath" }
    if ($map['WSB_CLEAN_EXIT'] -ne 'True') { Stop-Fail "WSB receipt unclean (expected WSB_CLEAN_EXIT=True): $RecPath" }
    $recSha = [string]$map['JEONGU_INSTALLER_SHA256']
    if ($recSha -notmatch '^[0-9a-fA-F]{64}$') { Stop-Fail "WSB receipt missing valid JEONGU_INSTALLER_SHA256: $RecPath" }
    if ($ActualSha -ine $recSha) { Stop-Fail "Installer SHA-256 mismatch against WSB receipt (actual=$ActualSha, receipt=$recSha)." }
    return $ActualSha
}
function Get-ProfileFileList([string]$ProfDir) {
    if (-not (Test-Path -LiteralPath $ProfDir -PathType Container)) { Stop-Fail "Profile directory not found: $ProfDir" }
    if (Test-Reparse $ProfDir) { Stop-Fail "Refusing reparse point ProfileDir: $ProfDir" }
    $rootNorm = Get-NormPath $ProfDir; $userDataNorm = (Join-Path $rootNorm 'userdata').ToLowerInvariant()
    $files = New-Object System.Collections.Generic.List[object]; $stack = New-Object System.Collections.Generic.Stack[string]
    $stack.Push($rootNorm)
    while ($stack.Count -gt 0) {
        $cur = $stack.Pop(); $curLow = $cur.ToLowerInvariant()
        $checkExclude = ($curLow -eq $rootNorm.ToLowerInvariant()) -or ($curLow -eq $userDataNorm)
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($cur)) {
            $attrs = [int][IO.File]::GetAttributes($entry)
            if (($attrs -band 0x400) -ne 0) { Stop-Fail "Refusing to follow reparse point inside profile: $entry" }
            if (($attrs -band 0x10) -ne 0) {
                if (-not $checkExclude -or ($excludedDirs -notcontains (Split-Path -Leaf $entry).ToLowerInvariant())) { $stack.Push($entry) }
            } else {
                $files.Add([PSCustomObject]@{ FullPath = $entry; RelativePath = $entry.Substring($rootNorm.Length + 1).Replace('\', '/') })
            }
        }
    }
    $relSet = @{}; foreach ($f in $files) { $relSet[$f.RelativePath.ToLowerInvariant()] = $true }
    foreach ($f in $files) {
        $low = $f.RelativePath.ToLowerInvariant()
        if ($low.EndsWith('.sqlite-wal') -and -not $relSet.ContainsKey($low.Substring(0, $low.Length - 4) + '-shm')) { Stop-Fail "Incomplete SQLite WAL/SHM pair (missing -shm): $($f.RelativePath)" }
        if ($low.EndsWith('.sqlite-shm') -and -not $relSet.ContainsKey($low.Substring(0, $low.Length - 4) + '-wal')) { Stop-Fail "Incomplete SQLite WAL/SHM pair (missing -wal): $($f.RelativePath)" }
    }
    return @($files.ToArray() | Sort-Object RelativePath)
}
function Get-RetentionPlan([string]$BkpRoot, [string]$RelDir, [int]$Keep, [string]$PinnedExe, [string]$PendingBackup, [string]$PreviousExe = '') {
    $bkps = New-Object System.Collections.Generic.List[object]
    if (Test-Path -LiteralPath $BkpRoot -PathType Container) {
        foreach ($d in @(Get-ChildItem -LiteralPath $BkpRoot -Directory -Filter 'jeongu-backup-*')) {
            $mf = Join-Path $d.FullName 'MANIFEST.json'
            if (Test-Path -LiteralPath $mf -PathType Leaf) {
                $p = Get-Content -LiteralPath $mf -Raw | ConvertFrom-Json
                $ts = if ($p.PSObject.Properties['createdUtc'] -and $p.createdUtc) {
                    if ($p.createdUtc -is [DateTime]) { $p.createdUtc.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } else { [string]$p.createdUtc }
                } else { '0' }
                $prev = if ($p.PSObject.Properties['previousInstaller'] -and $p.previousInstaller) { [string]$p.previousInstaller.path } else { '' }
                $bkps.Add([PSCustomObject]@{ Name = $d.Name; FullName = $d.FullName; Previous = $prev; SortKey = "$ts|$($d.Name)" })
            }
        }
    }
    if ($PendingBackup) { $bkps.Add([PSCustomObject]@{ Name = $PendingBackup; FullName = ''; Previous = $PreviousExe; SortKey = "9999-99-99T99:99:99Z|$PendingBackup" }) }
    $sortedBkps = @($bkps.ToArray() | Sort-Object SortKey -Descending)
    $moveBkps = if ($sortedBkps.Count -gt $Keep) { @($sortedBkps | Select-Object -Skip $Keep | Where-Object { $_.FullName }) } else { @() }

    $moveRels = New-Object System.Collections.Generic.List[object]
    if (Test-Path -LiteralPath $RelDir -PathType Container) {
        $exes = @(Get-ChildItem -LiteralPath $RelDir -File -Filter 'JeonGu-*.exe' |
            ForEach-Object { [PSCustomObject]@{ File = $_; Norm = (Get-NormPath $_.FullName).ToLowerInvariant(); SortKey = (Get-ReleaseSortKey $_) } } |
            Sort-Object SortKey -Descending)
        # A kept backup cannot roll the app back without the installer it names.
        $pinned = @($PinnedExe) + @($sortedBkps | Select-Object -First $Keep | ForEach-Object { $_.Previous })
        $kept = New-Object System.Collections.Generic.List[string]
        foreach ($path in @($pinned | Where-Object { $_ })) {
            $norm = (Get-NormPath $path).ToLowerInvariant()
            if (-not $kept.Contains($norm) -and ($exes | Where-Object { $_.Norm -eq $norm })) { $kept.Add($norm) }
        }
        foreach ($e in $exes) {
            if ($kept.Contains($e.Norm)) { continue }
            if ($kept.Count -lt $Keep) { $kept.Add($e.Norm); continue }
            $moveRels.Add($e.File)
            $bmap = "$($e.File.FullName).blockmap"
            if (Test-Path -LiteralPath $bmap -PathType Leaf) { $moveRels.Add((Get-Item -LiteralPath $bmap)) }
        }
    }
    return [PSCustomObject]@{ Backups = $moveBkps; Releases = $moveRels.ToArray() }
}
function Invoke-ArchiveRetention([object]$Plan, [string]$ArchRoot, [string]$BatchDir, [bool]$Dry) {
    if ((@($Plan.Backups).Count + @($Plan.Releases).Count) -eq 0) { Write-Out 'ARCHIVE_MOVED=0'; return }
    Assert-ArchiveReady $ArchRoot $BatchDir
    if ($Dry) {
        Write-Out "DRY_RUN_ARCHIVE_BATCH=$BatchDir"
        Write-Out "DRY_RUN_ARCHIVE_BACKUPS=$((@($Plan.Backups) | ForEach-Object { $_.Name }) -join ',')"
        Write-Out "DRY_RUN_ARCHIVE_RELEASES=$((@($Plan.Releases) | ForEach-Object { $_.Name }) -join ',')"
        return
    }
    New-Item -ItemType Directory -Path $BatchDir | Out-Null
    $records = New-Object System.Collections.Generic.List[object]
    if (@($Plan.Backups).Count -gt 0) {
        $destRoot = Join-Path $BatchDir 'profile-backups'; New-Item -ItemType Directory -Path $destRoot | Out-Null
        foreach ($b in @($Plan.Backups)) {
            $dest = Join-Path $destRoot $b.Name
            $mfSha = Get-Sha256Lower (Join-Path $b.FullName 'MANIFEST.json')
            Move-Item -LiteralPath $b.FullName -Destination $dest
            $records.Add([ordered]@{ kind = 'profile-backup'; source = $b.FullName; archivedPath = "profile-backups/$($b.Name)"; manifestSha256 = $mfSha })
        }
    }
    if (@($Plan.Releases).Count -gt 0) {
        $destRoot = Join-Path $BatchDir 'releases'; New-Item -ItemType Directory -Path $destRoot | Out-Null
        foreach ($f in @($Plan.Releases)) {
            $sha = Get-Sha256Lower $f.FullName
            Move-Item -LiteralPath $f.FullName -Destination (Join-Path $destRoot $f.Name)
            $records.Add([ordered]@{ kind = 'release'; source = $f.FullName; archivedPath = "releases/$($f.Name)"; bytes = [int64]$f.Length; sha256 = $sha })
        }
    }
    Write-JsonAtomic (Join-Path $BatchDir 'MANIFEST.json') ([ordered]@{ schema = 'jeongu-update/archive-manifest@1'; createdUtc = $nowUtc.ToString('yyyy-MM-ddTHH:mm:ssZ'); items = $records.ToArray() })
    Write-Out "ARCHIVE_BATCH=$BatchDir"; Write-Out "ARCHIVE_MOVED=$($records.Count)"
}

$logDir = if ($PSCmdlet.ParameterSetName -eq 'Rollback' -and -not $PSBoundParameters.ContainsKey('BackupRoot')) {
    Split-Path -Parent (Get-NormPath $Rollback)
} else { $BackupRoot }
$script:logPath = Join-Path $logDir 'last-update.log'
$safeCheckPaths = @($ProfileDir, $InstallDir, $BackupRoot, $logDir, $ArchiveRoot, $ReleaseDir)
if ($PSCmdlet.ParameterSetName -eq 'Rollback') { $safeCheckPaths += $Rollback }
Assert-SafeTargets $safeCheckPaths $ProfileDir $BackupRoot $ArchiveRoot
if (-not $isDryRun) {
    $script:logReady = $true
    Add-Log "STARTED_UTC=$($nowUtc.ToString('yyyy-MM-ddTHH:mm:ssZ')) MODE=$($PSCmdlet.ParameterSetName) RUN_STAMP=$RunStamp"
}
if ($PSCmdlet.ParameterSetName -eq 'Retention') {
    $plan = Get-RetentionPlan $BackupRoot $ReleaseDir $KeepLast '' ''
    if ($isDryRun) { Write-Out 'DRY_RUN=True' }
    Invoke-ArchiveRetention $plan $ArchiveRoot (Join-Path $ArchiveRoot "$datePrefix-jeongu-retention-$RunStamp") $isDryRun
    if ($script:logReady) { Write-Out "LOG_FILE=$($script:logPath)"; Save-RunLog }
    exit 0
}
Assert-JeonGuNotRunning $InstallDir

if ($PSCmdlet.ParameterSetName -eq 'Rollback') {
    if ((Test-Reparse $ProfileDir) -or (Test-Reparse $Rollback)) { Stop-Fail "Refusing reparse point in rollback paths." }
    $mfPath = Join-Path $Rollback 'MANIFEST.json'
    if (-not (Test-Path -LiteralPath $mfPath -PathType Leaf)) { Stop-Fail "Backup MANIFEST.json not found: $mfPath" }
    $mf = Get-Content -LiteralPath $mfPath -Raw | ConvertFrom-Json
    if (-not $mf.PSObject.Properties['files'] -or @($mf.files).Count -eq 0) { Stop-Fail "Backup manifest has no files: $mfPath" }
    $verified = New-Object System.Collections.Generic.List[object]; $skippedProjects = 0
    foreach ($e in @($mf.files)) {
        $rel = [string]$e.relativePath
        if (-not $rel -or $rel.StartsWith('/') -or $rel.StartsWith('\') -or ($rel -match '(^|[\\/])\.\.([\\/]|$)') -or ($rel -match '^[A-Za-z]:')) { Stop-Fail "Unsafe relativePath in manifest: $rel" }
        $src = Join-Path $Rollback ($rel.Replace('/', '\')); $dst = Join-Path $ProfileDir ($rel.Replace('/', '\'))
        # Windows also resolves './projects' and 'projects.' to the live projects folder, so compare the resolved path too.
        if (($rel -match '^projects(?:[\\/]|$)') -or (Test-UnderPath $dst (Join-Path $ProfileDir 'projects'))) { $skippedProjects++; continue }
        if (-not (Test-UnderPath $src $Rollback) -or -not (Test-UnderPath $dst $ProfileDir)) { Stop-Fail "Manifest path escapes root: $rel" }
        if ((Test-ReparseInPath $Rollback $src) -or (Test-ReparseInPath $ProfileDir $dst)) { Stop-Fail "Refusing reparse point in rollback path: $rel" }
        if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { Stop-Fail "Invalid or missing rollback path: $rel" }
        $sha = Get-Sha256Lower $src
        if ([int64](Get-Item -LiteralPath $src -Force).Length -ne [int64]$e.bytes -or $sha -ine [string]$e.sha256) { Stop-Fail "Backup file SHA-256 mismatch for $rel." }
        $verified.Add([PSCustomObject]@{ Rel = $rel; Src = $src; Dst = $dst; Bytes = [int64]$e.bytes; Sha256 = $sha })
    }
    if ($verified.Count -eq 0) { Stop-Fail "Backup manifest has no restorable files outside projects/: $mfPath" }
    $toArchive = New-Object System.Collections.Generic.List[string]
    foreach ($v in $verified) {
        if ((Test-Path -LiteralPath $v.Dst -PathType Leaf) -and (-not $toArchive.Contains($v.Rel))) { $toArchive.Add($v.Rel) }
        if ($v.Rel.ToLowerInvariant().EndsWith('.sqlite')) {
            foreach ($suf in @('-wal', '-shm')) {
                $sideRel = "$($v.Rel)$suf"
                if (Test-ReparseInPath $ProfileDir "$($v.Dst)$suf") { Stop-Fail "Refusing reparse point in rollback path: $sideRel" }
                if ((Test-Path -LiteralPath "$($v.Dst)$suf" -PathType Leaf) -and (-not $toArchive.Contains($sideRel))) { $toArchive.Add($sideRel) }
            }
        }
    }
    $preBatch = Join-Path $ArchiveRoot "$datePrefix-jeongu-pre-rollback-$RunStamp"
    if ($toArchive.Count -gt 0) { Assert-ArchiveReady $ArchiveRoot $preBatch }
    # An older app refuses a newer database and a newer app migrates an older one, so both go back together.
    $prevVer = if ($mf.PSObject.Properties['previousVersion']) { [string]$mf.previousVersion } else { '' }
    if ($prevVer -notmatch '^\d[0-9A-Za-z.-]*$') { Stop-Fail "The backup does not say which JeonGu version it belongs to, so nothing was changed: $mfPath" }
    $appInstaller = ''
    if ((Get-InstalledVersion $InstallDir) -ne $prevVer) {
        $recorded = if ($mf.PSObject.Properties['previousInstaller']) { $mf.previousInstaller } else { $null }
        $appInstaller = if ($RollbackInstallerPath) { $RollbackInstallerPath } elseif ($recorded) { [string]$recorded.path } else { '' }
        if (-not $appInstaller) { Stop-Fail "The backup does not record the installer for JeonGu $prevVer, so nothing was changed. Name it with -RollbackInstallerPath." }
        $appSha = Assert-InstallerFor $appInstaller $prevVer
        if (-not $recorded) {
            if (-not $ReceiptPath) { $ReceiptPath = Find-WsbReceipt $appInstaller $appSha $ReceiptDir }
            [void](Verify-WsbReceipt $appInstaller $ReceiptPath $appSha)
        } elseif ($appSha -ine [string]$recorded.sha256) { Stop-Fail "Installer SHA-256 mismatch against the backup (actual=$appSha, recorded=$($recorded.sha256)): $appInstaller" }
    }
    if ($isDryRun) { Write-Output 'DRY_RUN=True'; Write-Output "DRY_RUN_ROLLBACK_APP_VERSION=$prevVer"; Write-Output "DRY_RUN_ROLLBACK_INSTALLER=$appInstaller"; Write-Output "DRY_RUN_ROLLBACK_FROM=$Rollback"; Write-Output "DRY_RUN_RESTORE_FILES=$($verified.Count)"; Write-Output "DRY_RUN_SKIPPED_PROJECTS=$skippedProjects"; exit 0 }
    if ($appInstaller) {
        Add-Log "ROLLBACK_INSTALLER=$appInstaller"
        $retry = 'The profile and the backup were not changed. Run the same rollback again.'
        $instExit = Invoke-Installer $appInstaller
        if ($instExit -ne 0) { Stop-Fail "The JeonGu $prevVer installer exited with code $instExit. $retry" }
        $nowVer = Get-InstalledVersion $InstallDir
        if ($nowVer -ne $prevVer) { Stop-Fail "JeonGu.exe still reports '$nowVer' after installing $prevVer. $retry" }
        Assert-JeonGuNotRunning $InstallDir
    }
    if ($toArchive.Count -gt 0) {
        New-Item -ItemType Directory -Path $preBatch | Out-Null
        $archRecs = New-Object System.Collections.Generic.List[object]
        foreach ($rel in $toArchive) {
            $curPath = Join-Path $ProfileDir ($rel.Replace('/', '\')); $archPath = Join-Path $preBatch ($rel.Replace('/', '\'))
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $archPath) | Out-Null
            $curItem = Get-Item -LiteralPath $curPath -Force; $curSha = Get-Sha256Lower $curPath
            Move-Item -LiteralPath $curPath -Destination $archPath -Force
            $archRecs.Add([ordered]@{ relativePath = $rel; bytes = [int64]$curItem.Length; sha256 = $curSha })
        }
        Write-JsonAtomic (Join-Path $preBatch 'MANIFEST.json') ([ordered]@{ schema = 'jeongu-update/pre-rollback-manifest@1'; createdUtc = $nowUtc.ToString('yyyy-MM-ddTHH:mm:ssZ'); files = $archRecs.ToArray() })
    }
    foreach ($v in $verified) { Copy-Verified $v.Src $v.Dst $v.Sha256 $v.Bytes }
    Write-Out 'ROLLBACK_OK=True'; Write-Out "ROLLBACK_APP_VERSION=$prevVer"; Write-Out "ROLLBACK_FILES=$($verified.Count)"; Write-Out "ROLLBACK_SKIPPED_PROJECTS=$skippedProjects"
    if ($script:logReady) { Write-Out "LOG_FILE=$($script:logPath)"; Save-RunLog }
    exit 0
}

if (-not $InstallerPath -and (Test-Path -LiteralPath $ReleaseDir -PathType Container)) {
    $newest = @(Get-ChildItem -LiteralPath $ReleaseDir -File -Filter 'JeonGu-*.exe' | ForEach-Object { [PSCustomObject]@{ File = $_; SortKey = (Get-ReleaseSortKey $_) } } | Sort-Object SortKey -Descending | Select-Object -First 1)
    if ($newest.Count -eq 1) { $InstallerPath = $newest[0].File.FullName }
}
$actualSha = Assert-InstallerReady $InstallerPath
if (-not $ReceiptPath) { $ReceiptPath = Find-WsbReceipt $InstallerPath $actualSha $ReceiptDir }
$exeSha = Verify-WsbReceipt $InstallerPath $ReceiptPath $actualSha
Add-Log "INSTALLER=$InstallerPath"
Add-Log "RECEIPT=$ReceiptPath"
Add-Log "INSTALLER_SHA256=$exeSha"
$prevVer = Get-InstalledVersion $InstallDir
$prevInstaller = if ($PreviousInstallerPath) { $PreviousInstallerPath } else { Find-ReleaseInstaller $ReleaseDir $prevVer }
$prevSha = if ($prevInstaller) { Assert-InstallerFor $prevInstaller $prevVer } else { '' }
if ($prevVer -and -not $prevInstaller) { Write-Out "WARNING=No installer for the current JeonGu $prevVer is in $ReleaseDir. Rolling back from this backup will need -RollbackInstallerPath." }
$profileFiles = @(Get-ProfileFileList $ProfileDir)
$backupName = "jeongu-backup-$RunStamp"; $backupDir = Join-Path $BackupRoot $backupName
if (Test-Path -LiteralPath $backupDir) { Stop-Fail "Backup destination already exists: $backupDir" }
$retPlan = Get-RetentionPlan $BackupRoot $ReleaseDir $KeepLast $InstallerPath $backupName $prevInstaller
$retBatch = Join-Path $ArchiveRoot "$datePrefix-jeongu-retention-$RunStamp"
if ((@($retPlan.Backups).Count + @($retPlan.Releases).Count) -gt 0) { Assert-ArchiveReady $ArchiveRoot $retBatch }
if ($isDryRun) {
    Write-Out 'DRY_RUN=True'; Write-Out "DRY_RUN_BACKUP_DIR=$backupDir"; Write-Out "DRY_RUN_INSTALLER=$InstallerPath"; Write-Out "DRY_RUN_RECEIPT=$ReceiptPath"; Write-Out "DRY_RUN_INSTALLER_SHA256=$exeSha"
    Invoke-ArchiveRetention $retPlan $ArchiveRoot $retBatch $true; exit 0
}
New-Item -ItemType Directory -Force -Path $BackupRoot | Out-Null; New-Item -ItemType Directory -Path $backupDir | Out-Null
$manifestFiles = New-Object System.Collections.Generic.List[object]
foreach ($f in $profileFiles) {
    $srcItem = Get-Item -LiteralPath $f.FullPath -Force; $srcSha = Get-Sha256Lower $f.FullPath
    Copy-Verified $f.FullPath (Join-Path $backupDir ($f.RelativePath.Replace('/', '\'))) $srcSha ([int64]$srcItem.Length)
    $manifestFiles.Add([ordered]@{ relativePath = $f.RelativePath; bytes = [int64]$srcItem.Length; sha256 = $srcSha })
}
Write-JsonAtomic (Join-Path $backupDir 'MANIFEST.json') ([ordered]@{
    schema = 'jeongu-update/backup-manifest@1'; createdUtc = $nowUtc.ToString('yyyy-MM-ddTHH:mm:ssZ'); previousVersion = if ($prevVer) { $prevVer } else { $null }
    previousInstaller = if ($prevInstaller) { [ordered]@{ path = Get-NormPath $prevInstaller; sha256 = $prevSha } } else { $null }
    profileDir = Get-NormPath $ProfileDir; installDir = Get-NormPath $InstallDir; excludedDirs = [object[]]@($excludedDirs)
    targetInstaller = [ordered]@{ path = Get-NormPath $InstallerPath; sha256 = $exeSha; receiptPath = Get-NormPath $ReceiptPath }
    files = $manifestFiles.ToArray()
})
$instExit = Invoke-Installer $InstallerPath
if ($instExit -ne 0) { Stop-Fail "Installer exited with code $instExit. Pre-install backup preserved at $backupDir. Rollback: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/jeongu-update.ps1 -Rollback `"$backupDir`"" }
Invoke-ArchiveRetention (Get-RetentionPlan $BackupRoot $ReleaseDir $KeepLast $InstallerPath '') $ArchiveRoot $retBatch $false
Write-Out "RECEIPT_PATH=$ReceiptPath"; Write-Out "BACKUP_DIR=$backupDir"; Write-Out "LOG_FILE=$($script:logPath)"; Write-Out 'UPDATE_OK=True'
Save-RunLog; exit 0
