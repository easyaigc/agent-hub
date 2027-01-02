param(
    [ValidateSet('start', 'stop', 'status', 'restart', 'uninstall')][string]$Action,
    [Parameter(Mandatory)][string]$NodePath,
    [Parameter(Mandatory)][string]$LauncherPath,
    [Parameter(Mandatory)][string]$WorkerPath,
    [Parameter(Mandatory)][string]$ConfigPath,
    [string]$LauncherRootsBase64 = '',
    [ValidateRange(1000, 45000)][int]$CommandBudgetMs = 45000,
    [ValidateSet('true', 'false')][string]$LoginAutostart = 'true'
)
$ErrorActionPreference = 'Stop'
$commandClock = [System.Diagnostics.Stopwatch]::StartNew()
$processQueryCount = 0
$processOwnerCheckCount = 0
$trackedProcessCount = 0
$taskRestoreFailed = $false
function Get-HostCommandTime { return $commandClock.ElapsedMilliseconds }
function Assert-HostCommandBudget {
    if ((Get-HostCommandTime) -ge $CommandBudgetMs) { throw 'HOST_COMMAND_TIMEOUT' }
}
function Get-HostQueryTimeout {
    Assert-HostCommandBudget
    return [Math]::Max(1, [Math]::Min(5, [Math]::Ceiling(($CommandBudgetMs - (Get-HostCommandTime)) / 1000)))
}
function Resolve-HostProcessFilter([string]$Filter) {
    $names = [System.Collections.Generic.List[string]]::new(); $pids = [System.Collections.Generic.List[uint32]]::new(); $ppids = [System.Collections.Generic.List[uint32]]::new()
    foreach ($raw in ($Filter -csplit '\s+OR\s+')) {
        $c = $raw.Trim()
        if ($c -match "^Name\s*=\s*'((?:\\'|[^'])+)'$") { $names.Add($Matches[1].Replace("\'", "'")) }
        elseif ($c -match '^ProcessId\s*=\s*(\d+)$') { $pids.Add([uint32]$Matches[1]) }
        elseif ($c -match '^ParentProcessId\s*=\s*(\d+)$') { $ppids.Add([uint32]$Matches[1]) }
        else { throw 'HOST_PROCESS_QUERY_REJECTED' }
    }
    if ($names.Count -eq 0 -and $pids.Count -eq 0 -and $ppids.Count -eq 0) { throw 'HOST_PROCESS_QUERY_REJECTED' }
    return @{ Names = $names.ToArray(); ProcessIds = $pids.ToArray(); ParentProcessIds = $ppids.ToArray() }
}
function Get-HostProcesses([string]$Filter) {
    if ([string]::IsNullOrWhiteSpace($Filter)) { throw 'HOST_PROCESS_QUERY_REJECTED' }
    if ($script:processQueryCount -ge 256) { throw 'HOST_PROCESS_QUERY_LIMIT' }
    $script:processQueryCount++
    $cimCmd = Get-Command -Name Get-CimInstance -ErrorAction SilentlyContinue
    if (([Environment]::OSVersion.Platform -eq 'Win32NT') -and ($null -eq $cimCmd -or $cimCmd.CommandType -ne 'Function')) {
        try {
            $p = Resolve-HostProcessFilter $Filter; Assert-HostCommandBudget; $null = Initialize-HostProcessIdentity
            $records = @([AgentHub.HostProcessQueryV1]::Query($p.Names, $p.ProcessIds, $p.ParentProcessIds)); Assert-HostCommandBudget; return $records
        } catch { if ($_.Exception.Message -eq 'HOST_COMMAND_TIMEOUT') { throw } }
    }
    $timeout = Get-HostQueryTimeout
    try {
        $records = @(Get-CimInstance -ClassName Win32_Process -Filter $Filter -Property ProcessId, ParentProcessId, CreationDate, ExecutablePath, CommandLine, SessionId -OperationTimeoutSec $timeout)
    } catch {
        Assert-HostCommandBudget
        throw 'HOST_PROCESS_QUERY_FAILED'
    }
    Assert-HostCommandBudget
    return $records
}
$taskName = 'CodexManage Host Agent'
$arguments = '"' + $WorkerPath + '" "' + $ConfigPath + '"'
$launcherArguments = '"' + $NodePath + '" ' + $arguments
# Node supplies only roots whose logical/physical helper files and DACLs were
# validated. This covers the current root and the exact Codex MSIX cache root
# across packaged/unpackaged callers, never a root learned from a task action.
$helperRoot = [Regex]::Replace($LauncherPath, '[\\/][^\\/]+[\\/][^\\/]+$', '')
$LauncherRootsJson = if ([string]::IsNullOrWhiteSpace($LauncherRootsBase64)) { '' } else { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($LauncherRootsBase64)) }
$helperRoots = if ([string]::IsNullOrWhiteSpace($LauncherRootsJson)) { @($helperRoot) } else { @(ConvertFrom-Json -InputObject $LauncherRootsJson) }
if ($helperRoots.Count -lt 1 -or $helperRoots.Count -gt 4 -or $helperRoot -notin $helperRoots) { throw 'Invalid private Host helper roots' }
foreach ($root in $helperRoots) {
    if ($root -isnot [string] -or [string]::IsNullOrWhiteSpace($root)) { throw 'Invalid private Host helper root' }
}
$rootPatterns = @($helperRoots | ForEach-Object { [Regex]::Escape($_) })
$launcherPattern = '^(?:' + ($rootPatterns -join '|') + ')[\\/](?:[a-f0-9]{64}[\\/]host-launcher\.exe|bin[\\/]agent-hub-win-launcher\.exe)$'
if ($LauncherPath -notmatch $launcherPattern) { throw 'Invalid private Host launcher path' }
function Test-HostLauncher([string]$Path) { return $Path -match $launcherPattern }
function Get-HostCommandPattern($Words, [string]$Suffix = '') {
    $quoted = @($Words) | ForEach-Object {
        $escaped = [Regex]::Escape($_)
        '(?:"' + $escaped + '"|' + $escaped + ')'
    }
    return '^\s*' + ($quoted -join '\s+') + $Suffix + '\s*$'
}
function Test-CurrentUserId([string]$UserId, [string]$Sid) {
    if ($UserId -eq $Sid) { return $true }
    if ([string]::IsNullOrWhiteSpace($UserId)) { return $false }
    try {
        return [System.Security.Principal.NTAccount]::new($UserId).Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $Sid
    } catch { return $false }
}

function Initialize-HostProcessIdentity {
    if ('AgentHub.HostProcessIdentityV1' -as [type]) { return }
    # Query token & process metadata via native Win32 APIs (no WMI/CIM latency,
    # no impersonation, privilege adjustment, PID reopen, or account lookup).
    Add-Type -TypeDefinition @'
using System;using System.Collections.Generic;using System.ComponentModel;using System.IO;using System.Runtime.InteropServices;using System.Security.Principal;using System.Text;
namespace AgentHub {
    public static class HostProcessIdentityV1 {
        [DllImport("advapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool OpenProcessToken(IntPtr p, uint a, out IntPtr t);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool CloseHandle(IntPtr h);
        public static string Read(IntPtr p) { IntPtr t; if (!OpenProcessToken(p, 8, out t)) throw new Win32Exception(Marshal.GetLastWin32Error()); try { using (var i = new WindowsIdentity(t)) { if (i.User == null) throw new InvalidOperationException("Missing process SID"); return i.User.Value; } } finally { CloseHandle(t); } }
    }
    public sealed class HostProcessRecordV1 { public uint ProcessId, ParentProcessId, SessionId; public DateTime CreationDate; public string ExecutablePath, CommandLine, Name; }
    public static class HostProcessQueryV1 {
        static readonly IntPtr BAD = new IntPtr(-1);
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PE32 { public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile; }
        [StructLayout(LayoutKind.Sequential)] struct US { public ushort Length, MaximumLength; public IntPtr Buffer; }
        [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr R0, R1, R2, R3, Pid, Ppid; }
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint f, uint p);
        [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool Process32FirstW(IntPtr s, ref PE32 e);
        [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool Process32NextW(IntPtr s, ref PE32 e);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint a, [MarshalAs(UnmanagedType.Bool)] bool i, uint p);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool GetProcessTimes(IntPtr p, out long c, out long e, out long k, out long u);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool ProcessIdToSessionId(uint p, out uint s);
        [DllImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool QueryFullProcessImageNameW(IntPtr p, uint f, StringBuilder b, ref uint n);
        [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr p, int c, IntPtr b, uint l, out uint r);
        [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr p, int c, out PBI b, uint l, out uint r);
        static string ReadImage(IntPtr p) { var sb = new StringBuilder(1024); uint n = (uint)sb.Capacity; while (!QueryFullProcessImageNameW(p, 0, sb, ref n)) { if (Marshal.GetLastWin32Error() != 122 || sb.Capacity >= 32768) return null; sb.EnsureCapacity(Math.Min(32768, sb.Capacity * 2)); n = (uint)sb.Capacity; } return sb.ToString(0, (int)n); }
        static string ReadCmd(IntPtr p) {
            uint len = 4096; int hdr = Marshal.SizeOf(typeof(US));
            for (int i = 0; i < 4; i++) { IntPtr buf = Marshal.AllocHGlobal((int)len); try { uint need; int st = NtQueryInformationProcess(p, 60, buf, len, out need); if (st == 0) { if (need < hdr || need > len) return null; var us = (US)Marshal.PtrToStructure(buf, typeof(US)); if (us.Length == 0) return ""; if (us.Buffer == IntPtr.Zero || (us.Length & 1) != 0 || us.Length > us.MaximumLength) return null; long b = buf.ToInt64(), ptr = us.Buffer.ToInt64(); if (ptr < b + hdr || ptr + us.Length > b + len) return null; return Marshal.PtrToStringUni(us.Buffer, us.Length / 2); } if (st == unchecked((int)0xC0000003)) throw new NotSupportedException("ProcessCommandLineInformation unsupported"); if ((st == unchecked((int)0xC0000004) || st == unchecked((int)0xC0000023) || st == unchecked((int)0x80000005)) && need > len && need <= 1048576) { len = need; continue; } return null; } finally { Marshal.FreeHGlobal(buf); } }
            return null;
        }
        public static HostProcessRecordV1[] Query(string[] names, uint[] pids, uint[] ppids) {
            var nameSet = new HashSet<string>(names ?? new string[0], StringComparer.OrdinalIgnoreCase); var pidSet = new HashSet<uint>(pids ?? new uint[0]); var ppidSet = new HashSet<uint>(ppids ?? new uint[0]);
            if (nameSet.Count == 0 && pidSet.Count == 0 && ppidSet.Count == 0) throw new ArgumentException("Empty filter");
            IntPtr snap = BAD; for (int i = 0; i < 3; i++) { snap = CreateToolhelp32Snapshot(2, 0); if (snap != IntPtr.Zero && snap != BAD) break; if (Marshal.GetLastWin32Error() != 24) break; }
            if (snap == IntPtr.Zero || snap == BAD) throw new Win32Exception(Marshal.GetLastWin32Error());
            var results = new List<HostProcessRecordV1>();
            try {
                var e = new PE32 { dwSize = (uint)Marshal.SizeOf(typeof(PE32)) }; if (!Process32FirstW(snap, ref e)) throw new Win32Exception(Marshal.GetLastWin32Error());
                do {
                    uint pid = e.th32ProcessID;
                    if (pid == 0 || (!pidSet.Contains(pid) && !ppidSet.Contains(e.th32ParentProcessID) && (e.szExeFile == null || !nameSet.Contains(e.szExeFile)))) continue;
                    IntPtr h = OpenProcess(0x1000, false, pid); if (h == IntPtr.Zero) continue;
                    try { PBI pbi; uint pbiLen; long c, x, k, u; uint sid; if (NtQueryInformationProcess(h, 0, out pbi, (uint)Marshal.SizeOf(typeof(PBI)), out pbiLen) != 0 || (uint)pbi.Pid.ToInt64() != pid) continue; uint ppid = (uint)pbi.Ppid.ToInt64(); string img = ReadImage(h); string nm = string.IsNullOrEmpty(img) ? e.szExeFile : Path.GetFileName(img); if (!pidSet.Contains(pid) && !ppidSet.Contains(ppid) && (nm == null || !nameSet.Contains(nm))) continue; if (!GetProcessTimes(h, out c, out x, out k, out u) || !ProcessIdToSessionId(pid, out sid)) continue; string cmd = ReadCmd(h); if ((pidSet.Contains(pid) || ppidSet.Contains(ppid)) && (img == null || cmd == null)) throw new Win32Exception(5); results.Add(new HostProcessRecordV1 { ProcessId = pid, ParentProcessId = ppid, CreationDate = DateTime.FromFileTime(c), ExecutablePath = img, CommandLine = cmd, SessionId = sid, Name = nm }); } finally { CloseHandle(h); }
                } while (Process32NextW(snap, ref e));
                int endErr = Marshal.GetLastWin32Error(); if (endErr != 18) throw new Win32Exception(endErr);
            } finally { CloseHandle(snap); }
            return results.ToArray();
        }
    }
}
'@
}

function Add-HostProcesses($Candidates, $Tracked, [string]$Sid) {
    $opened = @{}
    try {
        foreach ($candidate in @($Candidates)) {
            Assert-HostCommandBudget
            if ($null -eq $candidate) { continue }
            $record = $candidate.Record
            if ($null -eq $record) { throw 'HOST_PROCESS_IDENTITY_MISSING' }
            $processId = [uint32]$record.ProcessId
            if ($processId -eq 0) { throw 'HOST_PROCESS_IDENTITY_MISSING' }
            if ($Tracked.ContainsKey($processId)) {
                if ($Tracked[$processId].Record.CreationDate -ne $record.CreationDate) { throw 'HOST_PROCESS_IDENTITY_CHANGED' }
                continue
            }
            if ($opened.ContainsKey($processId)) { continue }
            if (($Tracked.Count + $opened.Count) -ge 128) { throw 'HOST_PROCESS_LIMIT' }
            $nativeProcess = Get-Process -Id $processId -ErrorAction SilentlyContinue
            if ($null -eq $nativeProcess) { continue }
            # Retain ALL handles before the fresh, bounded identity query. A PID
            # reused before/after that query cannot redirect cleanup to a new process.
            $opened[$processId] = @{ Record = $record; Process = $nativeProcess; Depth = $candidate.Depth }
            try { $null = $nativeProcess.Handle }
            catch { if (-not $nativeProcess.HasExited) { throw } }
        }
        $ids = @($opened.Keys)
        for ($offset = 0; $offset -lt $ids.Count; $offset += 16) {
            Assert-HostCommandBudget
            $batch = @($ids | Select-Object -Skip $offset -First 16)
            $clauses = @($batch | ForEach-Object { "ProcessId = $_" })
            $currentById = @{}
            foreach ($current in @(Get-HostProcesses ($clauses -join ' OR '))) {
                $currentById[[uint32]$current.ProcessId] = $current
            }
            foreach ($processId in $batch) {
                Assert-HostCommandBudget
                $entry = $opened[$processId]
                $record = $entry.Record
                $nativeProcess = $entry.Process
                try {
                    if ($nativeProcess.HasExited) { continue }
                    $current = $currentById[$processId]
                    if ($null -eq $current) { if ($nativeProcess.HasExited) { continue }; throw 'HOST_PROCESS_IDENTITY_CHANGED' }
                    if ([Math]::Abs(($current.CreationDate.ToUniversalTime() - $record.CreationDate.ToUniversalTime()).Ticks) -gt 10000 -or
                        $current.ParentProcessId -ne $record.ParentProcessId -or $current.SessionId -ne $record.SessionId -or
                        ($null -ne $nativeProcess.SessionId -and [uint32]$nativeProcess.SessionId -ne [uint32]$current.SessionId) -or
                        $current.ExecutablePath -ne $record.ExecutablePath -or $current.CommandLine -ne $record.CommandLine -or
                        [Math]::Abs(($nativeProcess.StartTime.ToUniversalTime() - $record.CreationDate.ToUniversalTime()).Ticks) -gt 10000) { throw 'HOST_PROCESS_IDENTITY_CHANGED' }
                    $script:processOwnerCheckCount++
                    try {
                        Initialize-HostProcessIdentity
                        $ownerSid = [AgentHub.HostProcessIdentityV1]::Read($nativeProcess.Handle)
                    }
                    catch { Assert-HostCommandBudget; throw 'HOST_PROCESS_OWNER_QUERY_FAILED' }
                    Assert-HostCommandBudget
                    if ($ownerSid -ne $Sid) { throw 'WRONG_HOST_PROCESS_OWNER' }
                    $Tracked[$processId] = @{ Record = $current; Process = $nativeProcess; Depth = $entry.Depth }
                    $script:trackedProcessCount = $Tracked.Count
                }
                catch { if (-not $nativeProcess.HasExited) { throw } }
            }
        }
    } finally {
        foreach ($processId in @($opened.Keys)) {
            $entry = $opened[$processId]
            if (-not $Tracked.ContainsKey($processId)) { $entry.Process.Dispose() }
        }
    }
}
function Update-HostRoots($Tracked, [string]$Sid) {
    # Provider-side Name filter and selected properties; never enumerate the whole machine.
    $nodeName = [Regex]::Match($NodePath, '[^\\/]+$').Value.Replace("'", "\'")
    $records = @(Get-HostProcesses "Name = '$nodeName' OR Name = 'host-launcher.exe' OR Name = 'agent-hub-win-launcher.exe'")
    $pattern = Get-HostCommandPattern @($NodePath, $WorkerPath, $ConfigPath) '(?:\s+--host-child)?'
    $candidates = @()
    foreach ($record in $records) {
        Assert-HostCommandBudget
        if (($record.ExecutablePath -eq $NodePath -or (Test-HostLauncher $record.ExecutablePath)) -and [string]::IsNullOrWhiteSpace($record.CommandLine)) { throw 'HOST_PROCESS_QUERY_FAILED' }
        if ($record.ExecutablePath -eq $NodePath -and $record.CommandLine -match $pattern) {
            $candidates += @{ Record = $record; Depth = 0 }
        } elseif ((Test-HostLauncher $record.ExecutablePath) -and
            $record.CommandLine -match (Get-HostCommandPattern @($record.ExecutablePath, $NodePath, $WorkerPath, $ConfigPath))) {
            $candidates += @{ Record = $record; Depth = 0 }
        }
    }
    Add-HostProcesses $candidates $Tracked $Sid
}
function Update-HostDescendants($Tracked, [string]$Sid, [bool]$LiveOnly = $false) {
    $visited = @{}
    do {
        Assert-HostCommandBudget
        $pending = @($Tracked.Keys | Where-Object { -not $visited.ContainsKey($_) -and (-not $LiveOnly -or -not $Tracked[$_].Process.HasExited) })
        for ($offset = 0; $offset -lt $pending.Count; $offset += 16) {
            $ids = @($pending | Select-Object -Skip $offset -First 16)
            $clauses = @($ids | ForEach-Object { "ProcessId = $_ OR ParentProcessId = $_" })
            # Include the current parent record to reject reused parent IDs.
            $records = @(Get-HostProcesses ($clauses -join ' OR '))
            $byId = @{}
            foreach ($record in $records) { $byId[[uint32]$record.ProcessId] = $record }
            $candidates = @()
            foreach ($record in $records) {
                $parent = $Tracked[[uint32]$record.ParentProcessId]
                $currentParent = $byId[[uint32]$record.ParentProcessId]
                if ($null -ne $currentParent -and $null -ne $parent -and $currentParent.CreationDate -ne $parent.Record.CreationDate) { continue }
                if ($null -ne $parent -and $record.CreationDate -ge $parent.Record.CreationDate -and
                    $record.SessionId -eq $parent.Record.SessionId) {
                    $candidates += @{ Record = $record; Depth = ($parent.Depth + 1) }
                }
            }
            Add-HostProcesses $candidates $Tracked $Sid
            foreach ($processId in $ids) { $visited[$processId] = $true }
        }
    } while ($pending.Count -gt 0)
}
function Stop-HostSupervisors($Tracked, $StopState) {
    foreach ($entry in @($Tracked.Values)) {
        Assert-HostCommandBudget
        if ($entry.Record.CommandLine -notmatch '\s+--host-child\s*$' -and
            $entry.Depth -eq 0 -and
            -not $entry.Process.HasExited) {
            $StopState.Issued = $true
            try { $entry.Process.Kill() } catch { if (-not $entry.Process.HasExited) { throw } }
        }
    }
}
function Wait-HostProcessExit($Tracked, [int]$WaitMs) {
    $until = [Math]::Min($CommandBudgetMs, (Get-HostCommandTime) + $WaitMs)
    while (@($Tracked.Values | Where-Object { -not $_.Process.WaitForExit(0) }).Count -gt 0) {
        Assert-HostCommandBudget
        if ((Get-HostCommandTime) -ge $until) { return $false }
        Start-Sleep -Milliseconds 100
    }
    return $true
}
function Stop-HostProcessTree($Task, [string]$Sid) {
    $tracked = @{}
    $wasRunning = $null -ne $Task -and $Task.State -eq 'Running'
    $wasEnabled = $null -ne $Task -and [bool]$Task.Settings.Enabled
    $orig = if ($null -ne $Task) { @{ E = $Task.Actions[0].Execute; A = $Task.Actions[0].Arguments; W = $Task.Actions[0].WorkingDirectory; U = $Task.Principal.UserId } } else { $null }
    $disabledTask = $false; $stopState = @{ Issued = $false }
    try {
        Assert-HostCommandBudget
        # Disable first: login/start-condition retries cannot race a stop/restart.
        if ($null -ne $Task) { $null = Disable-ScheduledTask -TaskName $taskName; $disabledTask = $true }
        Assert-HostCommandBudget
        Update-HostRoots $tracked $Sid
        Update-HostDescendants $tracked $Sid
        if ($wasRunning) {
            Assert-HostCommandBudget
            $stopState.Issued = $true
            Stop-ScheduledTask -TaskName $taskName
            $taskUntil = [Math]::Min($CommandBudgetMs, (Get-HostCommandTime) + 5000)
            while ((Get-ScheduledTask -TaskName $taskName).State -eq 'Running') {
                Assert-HostCommandBudget
                if ((Get-HostCommandTime) -ge $taskUntil) { throw 'HOST_STOP_TIMEOUT' }
                Start-Sleep -Milliseconds 100
            }
            Assert-HostCommandBudget
        }
        Stop-HostSupervisors $tracked $stopState
        # Capture a child born during the first snapshot/task stop, even if its
        # retained parent has since exited. No repeated root or whole-machine scan.
        Update-HostDescendants $tracked $Sid
        $graceful = Wait-HostProcessExit $tracked 5000
        if (-not $graceful) { Update-HostDescendants $tracked $Sid $true }
        # One final narrow root probe catches a disconnected --host-child.
        $before = $tracked.Count
        Update-HostRoots $tracked $Sid
        if ($tracked.Count -gt $before) {
            Stop-HostSupervisors $tracked $stopState
            Update-HostDescendants $tracked $Sid
        }
        foreach ($entry in @($tracked.Values | Sort-Object -Property Depth -Descending)) {
            Assert-HostCommandBudget
            if (-not $entry.Process.HasExited) {
                $stopState.Issued = $true
                try { $entry.Process.Kill() } catch { if (-not $entry.Process.HasExited) { throw } }
            }
        }
        # A single shared exit wait, not one second multiplied by every process.
        if (-not (Wait-HostProcessExit $tracked 2000)) { throw 'HOST_CHILD_STOP_TIMEOUT' }
        Assert-HostCommandBudget
    } catch {
        if ($disabledTask -and $wasEnabled -and -not $stopState.Issued) {
            try {
                $sameOrig = { param($t) Assert-HostTaskIdentity $t $Sid; if ($t.Actions[0].Execute -cne $orig.E -or $t.Actions[0].Arguments -cne $orig.A -or $t.Actions[0].WorkingDirectory -cne $orig.W -or $t.Principal.UserId -cne $orig.U) { throw 'UNRELATED_SCHEDULED_TASK' } }
                $cur = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop; & $sameOrig $cur
                if (-not $cur.Settings.Enabled) { $null = Enable-ScheduledTask -TaskName $taskName; $after = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop; & $sameOrig $after; if (-not $after.Settings.Enabled) { $script:taskRestoreFailed = $true } }
            } catch { $script:taskRestoreFailed = $true }
        }
        throw
    } finally {
        foreach ($entry in @($tracked.Values)) { $entry.Process.Dispose() }
    }
}
function Assert-HostTaskIdentity($Candidate, [string]$Sid) {
    if ($null -eq $Candidate -or ($Candidate.PSObject.Properties['TaskPath'] -and $Candidate.TaskPath -ne '\')) { throw 'UNRELATED_SCHEDULED_TASK' }
    $legacyAction = $Candidate.Actions.Count -eq 1 -and $Candidate.Actions[0].Execute -eq $NodePath -and $Candidate.Actions[0].Arguments -eq $arguments
    $hiddenAction = $Candidate.Actions.Count -eq 1 -and (Test-HostLauncher $Candidate.Actions[0].Execute) -and $Candidate.Actions[0].Arguments -eq $launcherArguments
    if (-not $legacyAction -and -not $hiddenAction) { throw 'UNRELATED_SCHEDULED_TASK' }
    if (-not (Test-CurrentUserId $Candidate.Principal.UserId $Sid)) { throw 'WRONG_TASK_OWNER' }
}

try {
    Assert-HostCommandBudget
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($null -ne $task) { Assert-HostTaskIdentity $task $sid }
    Assert-HostCommandBudget
    if ($Action -eq 'stop' -or $Action -eq 'restart' -or $Action -eq 'uninstall') { Stop-HostProcessTree $task $sid }
    if ($Action -eq 'uninstall' -and $null -ne $task) {
        Assert-HostCommandBudget
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    if ($Action -eq 'start' -or $Action -eq 'restart') {
        Assert-HostCommandBudget
        $principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
        $jobAction = New-ScheduledTaskAction -Execute $LauncherPath -Argument $launcherArguments -WorkingDirectory (Split-Path -Parent $WorkerPath)
        if ($LoginAutostart -eq 'true') {
            $loginTrigger = New-ScheduledTaskTrigger -AtLogOn -User $sid
            # RestartOnFailure is not an outer supervisor liveness guarantee (e.g.
            # 0xC000013A). Re-enter the SAME task every minute; IgnoreNew below
            # preserves a running instance. No Duration/EndBoundary means no expiry.
            $recoveryTrigger = New-ScheduledTaskTrigger -Once -At ([datetime]::Now.AddMinutes(1)) -RepetitionInterval ([TimeSpan]::FromMinutes(1))
            $recoveryTrigger.Repetition.StopAtDurationEnd = $false
            $triggers = @($loginTrigger, $recoveryTrigger)
            # Task Scheduler defaults to 7 (BelowNormal), inherited by Node and its
            # native helpers. This interactive user service needs ordinary scheduling
            # for bounded IPC; 4 is Normal, with the same limited user token.
            $settings = New-ScheduledTaskSettingsSet -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval ([TimeSpan]::FromMinutes(1)) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
            if ($null -eq $task) {
                $null = Register-ScheduledTask -TaskName $taskName -Action $jobAction -Principal $principal -Trigger $triggers -Settings $settings
            } else {
                # Updating the action preserves a running legacy Node; restart
                # applies the launcher immediately. Owner and private paths stay.
                $null = Set-ScheduledTask -TaskName $taskName -Action $jobAction -Trigger $triggers -Settings $settings
            }
        } else {
            # Session-only mode: remove logon/periodic triggers and StartWhenAvailable
            # while keeping the inner worker supervisor active for the current session.
            $settings = New-ScheduledTaskSettingsSet -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
            $definition = New-ScheduledTask -Action $jobAction -Principal $principal -Settings $settings
            $null = Register-ScheduledTask -TaskName $taskName -InputObject $definition -Force
        }
        Assert-HostCommandBudget
        $null = Enable-ScheduledTask -TaskName $taskName
        Assert-HostCommandBudget
        if ((Get-ScheduledTask -TaskName $taskName).State -ne 'Running') { Assert-HostCommandBudget; Start-ScheduledTask -TaskName $taskName }
    }
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    # $LoginAutostart is a string parameter. PowerShell variable names ignore case.
    $observedLoginAutostart = $false
    $periodicRecovery = $false
    if ($null -ne $task -and $task.Settings.Enabled) {
        foreach ($trigger in $task.Triggers) {
            if ($trigger.Enabled -and $trigger.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and (Test-CurrentUserId $trigger.UserId $sid)) { $observedLoginAutostart = $true }
            if ($trigger.Enabled -and $trigger.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' -and
                [string]::IsNullOrWhiteSpace($trigger.EndBoundary) -and
                [string]::IsNullOrWhiteSpace($trigger.Repetition.Duration) -and
                -not $trigger.Repetition.StopAtDurationEnd -and
                ($task.Settings.MultipleInstances -eq 2 -or [string]$task.Settings.MultipleInstances -eq 'IgnoreNew')) {
                try {
                    if ([System.Xml.XmlConvert]::ToTimeSpan($trigger.Repetition.Interval) -eq [TimeSpan]::FromMinutes(1)) { $periodicRecovery = $true }
                } catch { # Malformed/legacy schedules are not registered recovery evidence.
                }
            }
        }
    }
    $info = if ($null -ne $task) { Get-ScheduledTaskInfo -TaskName $taskName } else { $null }
    $consoleLaunch = if ($null -eq $task) { 'not-installed' } elseif (Test-HostLauncher $task.Actions[0].Execute) { 'native-hidden-wait' } else { 'legacy-console' }
    Assert-HostCommandBudget
    @{ taskPriority = if ($null -ne $task) { $task.Settings.Priority } else { $null }; consoleLaunch = $consoleLaunch; recoveryPolicy = 'observed-exit-restart'; outerRecoveryPolicy = 'periodic-trigger-ignore-running'; periodicRecovery = $periodicRecovery; periodicRecoveryInterval = if ($periodicRecovery) { 'PT1M' } else { $null }; liveHttpRecovery = 'diagnostic-only'; desktopRefresh = 'validated-at-worker-start'; commandElapsedMs = Get-HostCommandTime; commandBudgetMs = $CommandBudgetMs; processQueries = $processQueryCount; ownerChecks = $processOwnerCheckCount; trackedProcesses = $trackedProcessCount; installed = $null -ne $task; running = $null -ne $task -and $task.State -eq 'Running'; loginAutostart = $observedLoginAutostart; task = $taskName; lastTaskResult = if ($null -ne $info) { $info.LastTaskResult } else { $null }; lastRunTime = if ($null -ne $info) { $info.LastRunTime.ToString('o') } else { $null }; nextRunTime = if ($null -ne $info -and $null -ne $info.NextRunTime) { $info.NextRunTime.ToString('o') } else { $null }; restartCount = if ($null -ne $task) { $task.Settings.RestartCount } else { $null }; restartInterval = if ($null -ne $task) { $task.Settings.RestartInterval } else { $null } } | ConvertTo-Json -Compress
} catch {
    $known = @('UNRELATED_SCHEDULED_TASK', 'WRONG_TASK_OWNER', 'HOST_PROCESS_IDENTITY_CHANGED', 'WRONG_HOST_PROCESS_OWNER', 'HOST_STOP_TIMEOUT', 'HOST_CHILD_STOP_TIMEOUT', 'HOST_TREE_STOP_TIMEOUT', 'HOST_COMMAND_TIMEOUT', 'HOST_PROCESS_QUERY_REJECTED', 'HOST_PROCESS_QUERY_LIMIT', 'HOST_PROCESS_LIMIT', 'HOST_PROCESS_QUERY_FAILED', 'HOST_PROCESS_OWNER_QUERY_FAILED')
    $reason = if ($_.Exception.Message -in $known) { $_.Exception.Message } else { 'UNAVAILABLE' }
    $restoreSuffix = if ($script:taskRestoreFailed) { ' taskRestoreFailed=true' } else { '' }
    [Console]::Error.WriteLine(('WINDOWS_HOST_TASK_REJECTED {0} elapsedMs={1} processQueries={2} ownerChecks={3}{4}' -f $reason, (Get-HostCommandTime), $processQueryCount, $processOwnerCheckCount, $restoreSuffix))
    exit 1
}
