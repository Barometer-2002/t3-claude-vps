#Requires -Version 7.0
<#
.SYNOPSIS
引导安装 Windows 桥接并验证 Linux VPS。
.DESCRIPTION
选择 T3 Code、ACP 或独立终端后，检查本机依赖，部署桥接并运行在线诊断。
.EXAMPLE
.\install.ps1
.EXAMPLE
.\install.ps1 -SshHost my-linux-host -Mode Both -Yes
.PARAMETER Mode
T3 注册原生 Provider，Acp 安装 ACP 包装器，Both 同时安装两者，Chat 只安装终端入口。
.PARAMETER SshHost
SSH 别名。省略时使用已保存或可迁移的连接配置。
.PARAMETER SkipRemote
复用已部署的 VPS 中继，安装后仍检查远端连接。
.PARAMETER ConfirmTakeover
允许接管名称相同但由另一套安装管理的 T3 Provider。
.PARAMETER Yes
使用给定参数执行。未指定 Mode 时使用 T3，省略 SshHost 时尝试读取已有配置。
#>
[CmdletBinding()]
param(
    [ValidateSet('T3', 'Acp', 'Both', 'Chat')]
    [string]$Mode,
    [string]$SshHost,
    [string]$RemoteRoot,
    [string]$RemoteNode,
    [string]$RemoteClaude,
    [switch]$SshMux,
    [switch]$SkipRemote,
    [switch]$ConfirmTakeover,
    [switch]$Yes,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8NoBom
if ([Console]::IsOutputRedirected) { [Console]::OutputEncoding = $utf8NoBom }

if ($Help) {
    Get-Help $PSCommandPath -Detailed
    return
}
if (-not $IsWindows) { throw '请在 Windows 的 PowerShell 7 中运行本安装引导。' }

$manage = Join-Path $PSScriptRoot 'src/cli/manage.mjs'
if (-not (Test-Path -LiteralPath $manage -PathType Leaf)) {
    throw '请解压完整发行包，再运行其中的 install.ps1。'
}
$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw '请先安装 Node.js 22 或以上版本，再打开 PowerShell 7。' }

if (-not $Mode) {
    if ($Yes) {
        $Mode = 'T3'
    } else {
        Write-Host '1  T3 Code（默认）'
        Write-Host '2  ACP 客户端'
        Write-Host '3  T3 Code 与 ACP'
        Write-Host '4  独立终端 chat'
        $choice = (Read-Host '选择接入方式，输入 1 至 4').Trim()
        $Mode = switch ($choice) {
            '1' { 'T3' }
            ''  { 'T3' }
            '2' { 'Acp' }
            '3' { 'Both' }
            '4' { 'Chat' }
            default { throw '接入方式无效，请输入 1 至 4。' }
        }
    }
}

$withAcp = $Mode -in 'Acp', 'Both'
$registerT3 = $Mode -in 'T3', 'Both'
$minimumNode = if ($withAcp) { 24 } else { 22 }
$nodeVersion = & $node.Source --version
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v([0-9]+)\.' -or [int]$Matches[1] -lt $minimumNode) {
    throw "当前接入方式需要 Node.js $minimumNode 或以上版本。"
}

$bridgeRoot = Join-Path $env:USERPROFILE '.claude-vps/v2'
$hasConfig = Test-Path -LiteralPath (Join-Path $bridgeRoot 'config.json') -PathType Leaf
if (-not $SshHost -and -not $hasConfig -and -not $Yes) {
    $SshHost = (Read-Host '输入 VPS 的 SSH 别名，已有旧版配置可留空尝试导入').Trim()
}

$configureArgs = @('configure')
if ($SshHost) { $configureArgs += @('--ssh-host', $SshHost) }
if ($RemoteRoot) { $configureArgs += @('--remote-root', $RemoteRoot) }
if ($RemoteNode) { $configureArgs += @('--remote-node', $RemoteNode) }
if ($RemoteClaude) { $configureArgs += @('--remote-claude', $RemoteClaude) }
if ($SshMux) { $configureArgs += '--ssh-mux' }
$installArgs = @('install')
if ($withAcp) { $installArgs += '--with-acp' }
if (-not $registerT3) { $installArgs += '--skip-t3' }
if ($SkipRemote) { $installArgs += '--skip-remote' }
if ($ConfirmTakeover) { $installArgs += '--confirm-takeover' }

Write-Host "接入方式 $Mode。本机将安装到 $bridgeRoot。"
if ($SshHost) { Write-Host "SSH 别名为 $SshHost。" }
if ($SkipRemote) { Write-Host '将复用 VPS 上已部署的中继。' }
else { Write-Host '将部署并验证 VPS 中继，再激活本机启动器。' }
if ($registerT3) { Write-Host '将注册 Claude VPS Provider，并保存已有注册的回滚记录。' }
if (-not $Yes -and (Read-Host '输入 y 开始安装') -notmatch '^(y|yes)$') {
    Write-Host '已取消安装。'
    return
}

function Invoke-BridgeManager {
    param([string[]]$Arguments, [switch]$AllowFailedChecks)

    $lines = & $node.Source $manage @Arguments
    if ($LASTEXITCODE -ne 0 -and -not $AllowFailedChecks) {
        throw "桥接管理命令 $($Arguments[0]) 失败，请按上方错误处理后重试。"
    }
    if (-not $lines) { throw "桥接管理命令 $($Arguments[0]) 未返回结果。" }
    return ($lines -join [Environment]::NewLine) | ConvertFrom-Json
}

function Show-BridgeChecks($Checks) {
    foreach ($check in $Checks.PSObject.Properties) {
        $detail = $check.Value.detail | ConvertTo-Json -Compress -Depth 8
        Write-Host ('  {0,-16} {1,-7} {2}' -f $check.Name, $check.Value.status, $detail)
    }
}

if (-not $hasConfig -or $configureArgs.Count -gt 1) {
    $null = Invoke-BridgeManager -Arguments $configureArgs
}
Write-Host '检查 Windows 依赖与连接配置。'
$preflight = Invoke-BridgeManager -Arguments @('diagnose') -AllowFailedChecks
# fastctx 由安装步骤按锁定版本下载并自检，安装前不检查。
$preflightNames = @('workspace', 'configuration', 'windowsSsh')
$requiredChecks = $preflight.checks | Select-Object -Property $preflightNames
Show-BridgeChecks $requiredChecks
foreach ($checkName in $preflightNames) {
    if ($requiredChecks.$checkName.status -ne 'pass') {
        throw '本机预检未通过。请处理上方结果，依赖说明见 docs/SETUP.md。'
    }
}

Write-Host '安装桥接。'
$installed = Invoke-BridgeManager -Arguments $installArgs
Write-Host '检查已安装入口、VPS 中继和 Claude 登录状态。'
$diagnosis = Invoke-BridgeManager -Arguments @('diagnose', '--live') -AllowFailedChecks
Show-BridgeChecks $diagnosis.checks
if ($diagnosis.ok -ne $true) {
    throw '安装已完成，在线诊断仍有失败项。排查后运行 node .\src\cli\manage.mjs diagnose --live。'
}

Write-Host '安装完成，在线诊断通过。'
if ($installed.registered) { Write-Host '重新加载 T3 Code，在 Provider 或模型选择器中选择 Claude VPS。' }
if ($installed.local.acpPath) { Write-Host "在 ACP 客户端中把 Agent 命令设为 $($installed.local.acpPath)" }
$chat = $installed.local.shims | Where-Object { $_ -like '*.cmd' } | Select-Object -First 1
if ($chat) { Write-Host "独立终端入口 $chat" }
else { Write-Host "独立终端可运行 $($installed.local.binaryPath) chat" }
Write-Host '用本机测试文件验证读写、审批和 Diff。卸载时运行 .\uninstall.ps1。'
