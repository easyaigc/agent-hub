# Read-only check of a bundled executable, never a state file or a caller-supplied path.
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Runtime,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Digest,
  [switch]$Installed
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
foreach ($module in @('Microsoft.PowerShell.Security','Microsoft.PowerShell.Management')) {
  Import-Module (Join-Path $PSHOME ('Modules\' + $module)) -ErrorAction Stop
}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$admin = 'S-1-5-32-544'
$allowed = @($user, 'S-1-5-18', $admin)
$profileDir = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
$root = Join-Path $profileDir '.config\agent-hub\windows-host-v1\programs'
$program = Join-Path $root $Runtime
$bin = Join-Path $program 'bin'
$exe = Join-Path $bin 'agent-hub-win-launcher.exe'
foreach ($path in @($root, $program, $bin, $exe)) {
  $item = Get-Item -LiteralPath $path -Force
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.PSIsContainer -ne ($path -ne $exe)) {
    throw 'UPGRADE_LAUNCHER_PATH_REJECTED'
  }
  $acl = Get-Acl -LiteralPath $path
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -notin $allowed) {
    throw 'UPGRADE_LAUNCHER_OWNER_REJECTED'
  }
  if (($path -eq $root -or -not $Installed) -and -not $acl.AreAccessRulesProtected) {
    throw 'UPGRADE_LAUNCHER_DACL_REJECTED'
  }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -eq 0) { throw 'UPGRADE_LAUNCHER_DACL_REJECTED' }
  $hasUser = $false
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace.AceType -ne 'AccessAllowed' -or $ace.SecurityIdentifier.Value -notin $allowed) {
      throw 'UPGRADE_LAUNCHER_DACL_REJECTED'
    }
    if ($ace.SecurityIdentifier.Value -ceq $user -and (([int]$ace.AceFlags -band [int][Security.AccessControl.AceFlags]::InheritOnly) -eq 0) -and $ace.AccessMask -ne 0) {
      $hasUser = $true
    }
  }
  if ($owner -cne $user -and -not $hasUser) {
    throw 'UPGRADE_LAUNCHER_OWNER_REJECTED'
  }
}
$stream = [IO.File]::Open($exe, 'Open', 'Read', 'Read')
try {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
  finally { $sha.Dispose() }
  if ($actual -cne $Digest) { throw 'UPGRADE_LAUNCHER_DIGEST_REJECTED' }
  $signature = Get-AuthenticodeSignature -LiteralPath $exe
  # Windows PowerShell 5 reads BOM-less scripts as ANSI. Keep the pinned publisher UTF-8.
  $publisher = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('5ZCI6IKl5Y2a55KA5Lq65bel5pm66IO956eR5oqA5pyJ6ZmQ5YWs5Y+4'))
  if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
      $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -cne $publisher) {
    throw 'UPGRADE_LAUNCHER_SIGNATURE_REJECTED'
  }
  [Console]::Out.WriteLine($actual)
} finally { $stream.Dispose() }
