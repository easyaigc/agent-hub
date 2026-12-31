param(
    [ValidateSet('peer', 'verify-service')][string]$Action = 'peer',
    [int]$ClientPort = 0,
    [int]$ListenerPort = 0,
    [int]$ProxyPid = 0,
    [int]$ExecutorPid = 0,
    [int]$ExecutorPort = 0,
    [switch]$Serve
)
$ErrorActionPreference = 'Stop'
try {
    foreach ($name in @('Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management')) {
        Import-Module (Join-Path $PSHOME ('Modules\' + $name)) -ErrorAction Stop
    }
} catch {
    [Console]::Error.WriteLine('WINDOWS_POWERSHELL_MODULE_UNAVAILABLE')
    exit 1
}
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class CodexManageSharedPeer {
    [DllImport("iphlpapi.dll", SetLastError=true)]
    static extern uint GetExtendedTcpTable(IntPtr table, ref uint size, bool order,
        uint addressFamily, uint tableClass, uint reserved);
    [StructLayout(LayoutKind.Sequential)]
    struct BasicProcessInformation {
        public int ExitStatus;
        public IntPtr Peb;
        public UIntPtr Affinity;
        public int Priority;
        public UIntPtr ProcessId, ParentId;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct TcpRow {
        public uint State, LocalAddress, LocalPort, RemoteAddress, RemotePort, ProcessId;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct TcpTable {
        public uint Count;
        public TcpRow FirstRow;
    }
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr process, int informationClass,
        out BasicProcessInformation information, int size, out int returned);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static int Port(uint value) { return (int)(((value & 255) << 8) | ((value >> 8) & 255)); }

    public static uint Parent(uint pid) {
        IntPtr process = OpenProcess(0x0400, false, pid);
        if (process == IntPtr.Zero) throw new Exception("PROCESS_QUERY_FAILED");
        try {
            BasicProcessInformation info; int returned;
            if (NtQueryInformationProcess(process, 0, out info,
                Marshal.SizeOf(typeof(BasicProcessInformation)), out returned) != 0 ||
                returned != Marshal.SizeOf(typeof(BasicProcessInformation)))
                throw new Exception("PROCESS_QUERY_FAILED");
            return checked((uint)info.ParentId.ToUInt64());
        } finally { CloseHandle(process); }
    }

    public static string Owner(uint pid) {
        IntPtr process = OpenProcess(0x1000, false, pid), token = IntPtr.Zero;
        if (process == IntPtr.Zero) throw new Exception("PROCESS_QUERY_FAILED");
        try {
            if (!OpenProcessToken(process, 8, out token)) throw new Exception("TOKEN_QUERY_FAILED");
            using (var identity = new WindowsIdentity(token)) return identity.User.Value;
        } finally { if (token != IntPtr.Zero) CloseHandle(token); CloseHandle(process); }
    }

    static TcpRow[] ReadTcpRows() {
        uint size = 0;
        uint status = GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 5, 0);
        if (status != 122) throw new Exception("TCP_TABLE_FAILED");
        for (int attempt = 0; attempt < 3; attempt++) {
            if (size < 4 || size > 4 * 1024 * 1024) throw new Exception("TCP_TABLE_FAILED");
            IntPtr buffer = Marshal.AllocHGlobal(checked((int)size));
            try {
                uint capacity = size;
                status = GetExtendedTcpTable(buffer, ref size, false, 2, 5, 0);
                if (status == 122) continue;
                if (status != 0) throw new Exception("TCP_TABLE_FAILED");
                int count = Marshal.ReadInt32(buffer);
                int offset = Marshal.OffsetOf(typeof(TcpTable), "FirstRow").ToInt32();
                int stride = Marshal.SizeOf(typeof(TcpRow));
                if (count < 0 || offset + (long)stride * count > capacity) throw new Exception("TCP_TABLE_FAILED");
                var rows = new TcpRow[count];
                for (int i = 0; i < count; i++) {
                    rows[i] = (TcpRow)Marshal.PtrToStructure(IntPtr.Add(buffer, offset + stride * i), typeof(TcpRow));
                }
                return rows;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        throw new Exception("TCP_TABLE_FAILED");
    }

    public static uint LoopbackClientPid(int clientPort, int listenerPort, uint proxyPid) {
        var rows = ReadTcpRows();
        int listeners = 0, peers = 0;
        uint peer = 0;
        foreach (var row in rows) {
            if (row.State == 2 && row.LocalAddress == 0x0100007f && Port(row.LocalPort) == listenerPort && row.ProcessId == proxyPid) listeners++;
            if (row.State == 5 && row.LocalAddress == 0x0100007f && Port(row.LocalPort) == clientPort &&
                row.RemoteAddress == 0x0100007f && Port(row.RemotePort) == listenerPort) {
                peers++; peer = row.ProcessId;
            }
        }
        if (listeners != 1 || peers != 1 || peer == 0) throw new Exception("SHARED_PEER_REJECTED");
        return peer;
    }

    public static uint[] LoopbackListeners(int port) {
        var rows = ReadTcpRows();
        var pids = new List<uint>();
        foreach (var row in rows) {
            if (row.State == 2 && row.LocalAddress == 0x0100007f && Port(row.LocalPort) == port) {
                if (!pids.Contains(row.ProcessId)) pids.Add(row.ProcessId);
            }
        }
        return pids.ToArray();
    }
}
'@
try {
    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $currentSession = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    if ($Action -eq 'peer') {
        if ($ClientPort -lt 1 -or $ClientPort -gt 65535 -or $ListenerPort -lt 1024 -or $ListenerPort -gt 65535 -or $ProxyPid -lt 1) {
            throw 'SHARED_PEER_REJECTED'
        }
        $peerId = [CodexManageSharedPeer]::LoopbackClientPid($ClientPort, $ListenerPort, [uint32]$ProxyPid)
        if ([CodexManageSharedPeer]::Owner($peerId) -ne $currentSid) { throw 'WRONG_DESKTOP_USER' }
        $proc = Get-Process -Id $peerId -ErrorAction Stop
        if ($proc.SessionId -ne $currentSession) { throw 'WRONG_DESKTOP_SESSION' }
        $exe = $proc.Path
        if (-not $exe) { throw 'DESKTOP_PATH_UNAVAILABLE' }
        $startedTicks = $proc.StartTime.ToUniversalTime().Ticks
        $parentId = [CodexManageSharedPeer]::Parent($peerId)
        $digest = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
        # Re-verify PID and start time to prevent PID reuse race.
        if ([CodexManageSharedPeer]::LoopbackClientPid($ClientPort, $ListenerPort, [uint32]$ProxyPid) -ne $peerId -or
            (Get-Process -Id $peerId -ErrorAction Stop).StartTime.ToUniversalTime().Ticks -ne $startedTicks) {
            throw 'SHARED_PEER_REJECTED'
        }
        @{
            pid = $peerId
            parentPid = $parentId
            startedAtUnixMs = [DateTimeOffset]::new($proc.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
            executable = $exe
            executableSha256 = $digest
            userSid = $currentSid
            sameUser = $true
            sameSession = $true
        } | ConvertTo-Json -Compress
    } else {
        if ($ExecutorPid -lt 1 -or $ExecutorPort -lt 1024 -or $ExecutorPort -gt 65535 -or $ProxyPid -lt 1 -or $ListenerPort -lt 1024 -or $ListenerPort -gt 65535) {
            throw 'SHARED_SERVICE_INVALID'
        }
        if ($Serve) { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) }
        do {
            if ($Serve) {
                $request = [Console]::ReadLine()
                if ($null -eq $request) { break }
                if ($request -notmatch '^[1-9][0-9]{0,9}$') { throw 'SHARED_SERVICE_INVALID' }
            }
            $execListeners = @([CodexManageSharedPeer]::LoopbackListeners($ExecutorPort))
            if ($execListeners.Count -ne 1 -or $execListeners[0] -ne [uint32]$ExecutorPid) {
                throw 'SHARED_EXECUTOR_LISTENER_MISMATCH'
            }
            $proxyListeners = @([CodexManageSharedPeer]::LoopbackListeners($ListenerPort))
            if ($proxyListeners.Count -ne 1 -or $proxyListeners[0] -ne [uint32]$ProxyPid) {
                throw 'SHARED_PROXY_LISTENER_MISMATCH'
            }
            if ([CodexManageSharedPeer]::Owner([uint32]$ExecutorPid) -ne $currentSid) { throw 'WRONG_DESKTOP_USER' }
            if ([CodexManageSharedPeer]::Owner([uint32]$ProxyPid) -ne $currentSid) { throw 'WRONG_DESKTOP_USER' }
            $execProc = Get-Process -Id $ExecutorPid -ErrorAction Stop
            $proxyProc = Get-Process -Id $ProxyPid -ErrorAction Stop
            if ($execProc.SessionId -ne $currentSession -or $proxyProc.SessionId -ne $currentSession) {
                throw 'WRONG_DESKTOP_SESSION'
            }
            if (-not $execProc.Path -or -not $proxyProc.Path) { throw 'DESKTOP_PATH_UNAVAILABLE' }
            $result = @{
                executorPid = [uint32]$ExecutorPid
                executorStartedAtUnixMs = [DateTimeOffset]::new($execProc.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
                executorPath = $execProc.Path
                proxyPid = [uint32]$ProxyPid
                proxyStartedAtUnixMs = [DateTimeOffset]::new($proxyProc.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
                proxyPath = $proxyProc.Path
                userSid = $currentSid
                sameUser = $true
                sameSession = $true
            } | ConvertTo-Json -Compress
            if ($Serve) { [Console]::WriteLine($request + "`t" + $result) }
            else { $result }
        } while ($Serve)
    }
} catch {
    $known = @(
        'SHARED_PEER_REJECTED',
        'SHARED_SERVICE_INVALID',
        'SHARED_EXECUTOR_LISTENER_MISMATCH',
        'SHARED_PROXY_LISTENER_MISMATCH',
        'WRONG_DESKTOP_USER',
        'WRONG_DESKTOP_SESSION',
        'DESKTOP_PATH_UNAVAILABLE',
        'PROCESS_QUERY_FAILED',
        'TOKEN_QUERY_FAILED',
        'TCP_TABLE_FAILED'
    )
    $reason = if ($_.Exception.Message -in $known) { $_.Exception.Message } else { 'WINDOWS_SHARED_PEER_FAILED' }
    [Console]::Error.WriteLine($reason)
    exit 1
}
