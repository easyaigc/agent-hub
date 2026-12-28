# Prepare private profile-v1 directories under %USERPROFILE%\.config\agent-hub\windows-host-v1
# for a first-time Windows Desktop Manager Host installation.
param(
    [string]$InstanceId = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
foreach ($module in @('Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Utility')) {
    Import-Module (Join-Path $PSHOME ('Modules\' + $module)) -ErrorAction Stop
}
. (Join-Path $PSScriptRoot '..\packages\codex-adapter\windows\private-bootstrap.ps1')

function Ensure-ProtectedHostDirectory([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) {
        New-HostBootstrapDirectory $Path
        return
    }
    # Verify non-reparse, safe owner, and no shared write permissions before tightening ACL.
    Assert-HostBootstrapPath $Path $false
    $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    if (-not $acl.AreAccessRulesProtected) {
        $security = [Security.AccessControl.DirectorySecurity]::new()
        $security.SetOwner($user)
        $security.SetAccessRuleProtection($true, $false)
        foreach ($sid in @($user.Value, 'S-1-5-18', 'S-1-5-32-544')) {
            $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                [Security.Principal.SecurityIdentifier]::new($sid),
                [Security.AccessControl.FileSystemRights]::FullControl,
                ([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit),
                [Security.AccessControl.PropagationFlags]::None,
                [Security.AccessControl.AccessControlType]::Allow
            ))
        }
        Set-Acl -LiteralPath $Path -AclObject $security
    }
    Assert-HostBootstrapPath $Path $true
}

$profileRoot = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
if ([string]::IsNullOrWhiteSpace($profileRoot)) { throw 'HOST_PROFILE_MISSING' }
Assert-HostBootstrapPath $profileRoot $false

$dotConfig = Join-Path $profileRoot '.config'
if (-not (Test-Path -LiteralPath $dotConfig)) {
    [void][IO.Directory]::CreateDirectory($dotConfig)
}
Assert-HostBootstrapPath $dotConfig $false

$hub = Join-Path $dotConfig 'agent-hub'
Ensure-ProtectedHostDirectory $hub

$v1 = Join-Path $hub 'windows-host-v1'
Ensure-ProtectedHostDirectory $v1

$programs = Join-Path $v1 'programs'
Ensure-ProtectedHostDirectory $programs

$instances = Join-Path $v1 'instances'
Ensure-ProtectedHostDirectory $instances

$instanceDir = $null
if (-not [string]::IsNullOrWhiteSpace($InstanceId)) {
    if ($InstanceId -cnotmatch '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$') {
        throw 'HOST_INSTALL_INSTANCE_ID_INVALID'
    }
    $instanceDir = Join-Path $instances $InstanceId
    Ensure-ProtectedHostDirectory $instanceDir
}

[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::Out.WriteLine((ConvertTo-Json -Compress @{
    ok = $true
    hub = $hub
    root = $v1
    programs = $programs
    instances = $instances
    instanceDir = $instanceDir
}))
