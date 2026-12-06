param(
    [ValidateSet('Get', 'Set')][string]$Action = 'Set',
    [Parameter(Mandatory)][ValidateSet('CODEX_APP_SERVER_WS_URL', 'CODEX_CLI_PATH', 'CODEX_APP_SERVER_FORCE_CLI')][string]$Name,
    [ValidateSet('User', 'Process')][string]$Scope = 'User',
    [string]$ValueFile
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
    if ($Action -eq 'Get') {
        [Console]::Write([string][Environment]::GetEnvironmentVariable($Name, $Scope))
        exit 0
    }
    if ($Name -eq 'CODEX_APP_SERVER_FORCE_CLI' -or -not $ValueFile) { throw 'INVALID_WRITE' }
    $inputValue = Get-Content -LiteralPath $ValueFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ('value' -notin $inputValue.PSObject.Properties.Name) { throw 'INVALID_VALUE' }
    if ($null -ne $inputValue.value -and $inputValue.value -isnot [string]) { throw 'INVALID_VALUE' }
    [Environment]::SetEnvironmentVariable($Name, $inputValue.value, $Scope)
    if ($Scope -eq 'Process') { exit 0 }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgentHubEnvBroadcast {
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
}
'@
    $out = [UIntPtr]::Zero
    [void][AgentHubEnvBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 0x0002, 5000, [ref]$out)
} catch {
    [Console]::Error.WriteLine('SHARED_USER_ENV_WRITE_FAILED')
    exit 1
}
