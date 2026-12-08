# Adapted from CC Desk Tunnel (https://github.com/sun168567/cc-desk-tunnel, commit 479f0ee).
# Copyright 2026 The CC Desk Tunnel authors. Licensed under the Apache License, Version 2.0.
# See NOTICE in the repository root.

param(
  [Parameter(Mandatory)][string]$Runtime,
  [Parameter(Mandatory)][string]$OpenSshDirectory,
  [Parameter(Mandatory)][int]$Port
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 is required.' }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
# Write only the DACL (not SACL/audit) so standard non-admin users succeed without SeSecurityPrivilege.
$security = [Security.AccessControl.DirectorySecurity]::new()
$security.SetAccessRuleProtection($true, $false)
$security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
[IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($Runtime), $security)

foreach ($file in Get-ChildItem -LiteralPath $Runtime -File) {
  $fileSecurity = [Security.AccessControl.FileSecurity]::new()
  $fileSecurity.SetAccessRuleProtection($true, $false)
  $fileSecurity.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
  [IO.FileSystemAclExtensions]::SetAccessControl([IO.FileInfo]::new($file.FullName), $fileSecurity)
}

$keygen = Join-Path $OpenSshDirectory 'ssh-keygen.exe'
foreach ($name in @('host', 'identity')) {
  if (Test-Path -LiteralPath (Join-Path $Runtime $name)) { continue }
  & $keygen -q -t ed25519 -N '' -f (Join-Path $Runtime $name)
  if ($LASTEXITCODE -ne 0) { throw 'ssh-keygen failed.' }
}

$publicKey = (Get-Content -LiteralPath (Join-Path $Runtime 'identity.pub') -Raw -Encoding utf8).Trim()
Set-Content -LiteralPath (Join-Path $Runtime 'authorized_keys') -Value $publicKey -Encoding utf8NoBOM

$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name.ToLowerInvariant()
$username = $account -replace '^.*\\', ''
$names = if ($account.StartsWith($env:COMPUTERNAME.ToLowerInvariant() + '\')) { @($username) } else { @($account, $username) }
$allowed = ($names | ForEach-Object { '"' + $_.Replace('\', '\\').Replace('"', '\"') + '"' }) -join ' '

# Win32-OpenSSH honors HKLM:\SOFTWARE\OpenSSH\DefaultShell globally. Normalize execution back to cmd.exe
# so fixed RemoteCommand lines (and sftp-server) behave identically regardless of machine DefaultShell.
$setting = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\OpenSSH' -ErrorAction SilentlyContinue
$shellPath = "$($setting.DefaultShell)"
$shellOption = "$($setting.DefaultShellCommandOption)".ToLowerInvariant()
$shell = 'cmd'
if ($shellPath) {
  $lower = $shellPath.Replace('/', '\').ToLowerInvariant()
  $shell = if ($lower.Contains('system32\cmd')) { 'cmd' }
    elseif ($lower.Contains('powershell') -or $lower.EndsWith('\pwsh.exe') -or $lower -eq 'pwsh.exe') { 'powershell' }
    elseif ($lower.Contains('\bash') -and -not $lower.Contains('\system32\')) { 'bash' }
    else { 'other' }
  $options = if ($shell -eq 'cmd') { @('', '/c') } else { @('', '-c', '-command') }
  if ($options -notcontains $shellOption) { $shell = 'other' }
}

$runCmd = "`$i=[Diagnostics.ProcessStartInfo]::new([IO.Path]::Combine([Environment]::SystemDirectory,'cmd.exe'),'/d /s /c '+[char]34+`$env:SSH_ORIGINAL_COMMAND+[char]34);`$i.UseShellExecute=`$false;`$p=[Diagnostics.Process]::Start(`$i);`$p.WaitForExit();exit `$p.ExitCode"
$forced = switch ($shell) {
  'powershell' { "ForceCommand $runCmd" }
  'bash' { "ForceCommand exec `"`$CLAUDE_VPS_PWSH`" -NoLogo -NoProfile -NonInteractive -EncodedCommand $([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($runCmd)))" }
  default { '' }
}

$path = $Runtime.Replace('\', '/')
$bin = $OpenSshDirectory.Replace('\', '/')
$sftpExe = Join-Path $OpenSshDirectory 'sftp-server.exe'
$sftpLine = if (Test-Path -LiteralPath $sftpExe) { "Subsystem sftp `"$bin/sftp-server.exe`"" } else { '' }
@"
Port $Port
ListenAddress 127.0.0.1
HostKey "$path/host"
AuthorizedKeysFile "$path/authorized_keys"
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowUsers $allowed
MaxStartups 64
MaxSessions 128
AllowTcpForwarding no
PermitTunnel no
X11Forwarding no
$sftpLine
LogLevel ERROR
$forced
"@ | Set-Content -LiteralPath (Join-Path $Runtime 'sshd_config') -Encoding utf8NoBOM

@{
  username = $username
  unsupportedShell = if ($shell -eq 'other') { $shellPath } else { $null }
  hostPublicKey = ((Get-Content -LiteralPath (Join-Path $Runtime 'host.pub') -Raw -Encoding utf8).Trim() -split ' ')[0..1] -join ' '
  privateKey = Get-Content -LiteralPath (Join-Path $Runtime 'identity') -Raw -Encoding utf8
} | ConvertTo-Json -Compress
