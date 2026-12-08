#Requires -Version 7.0
<#
.SYNOPSIS
引导卸载 Windows 上的 T3 Claude VPS 桥接。
.DESCRIPTION
关闭使用中的桥接会话后运行。管理器会恢复原有 T3 Provider 注册，移除桥接管理的本机版本和启动入口。
默认保留连接配置。本机项目与会话数据、VPS 中继和 Claude 登录状态均保留。
.EXAMPLE
.\uninstall.ps1
.EXAMPLE
.\uninstall.ps1 -RemoveConfig -Yes
.PARAMETER RemoveConfig
同时删除 Windows 上的 .claude-vps/v2/config.json。
.PARAMETER Yes
按给定参数执行卸载，跳过交互确认。
#>
[CmdletBinding()]
param(
    [switch]$RemoveConfig,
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
if (-not $IsWindows) { throw '请在 Windows 的 PowerShell 7 中运行本卸载引导。' }

$manage = Join-Path $PSScriptRoot 'src/cli/manage.mjs'
if (-not (Test-Path -LiteralPath $manage -PathType Leaf)) {
    throw '请解压完整发行包，再运行其中的 uninstall.ps1。'
}
$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw '卸载需要 Node.js 22 或以上版本。' }
$nodeVersion = & $node.Source --version
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v([0-9]+)\.' -or [int]$Matches[1] -lt 22) {
    throw '卸载需要 Node.js 22 或以上版本。'
}

Write-Host '请先结束 T3 Code、ACP 和独立终端里正在运行的桥接会话。'
Write-Host '将恢复原有 T3 Provider 注册，移除受管理的 Windows 桥接版本和启动入口。'
Write-Host '项目文件、会话数据、VPS 中继和 Claude 登录状态将保留。'
if ($RemoveConfig) {
    Write-Host '已选择同时删除 Windows 连接配置 .claude-vps/v2/config.json。'
} else {
    Write-Host 'Windows 连接配置将保留，可供重装使用。'
}
if (-not $Yes -and (Read-Host '输入 y 确认卸载') -notmatch '^(y|yes)$') {
    Write-Host '已取消卸载。'
    return
}

$uninstallArgs = @('uninstall')
if ($RemoveConfig) { $uninstallArgs += '--remove-config' }
$lines = & $node.Source $manage @uninstallArgs
if ($LASTEXITCODE -ne 0) {
    throw '卸载未完成。请按上方错误检查 T3 注册或关闭仍在运行的启动器后重试。'
}
$result = ($lines -join [Environment]::NewLine) | ConvertFrom-Json
if ($result.uninstalled -ne $true) { throw '桥接管理器未确认卸载完成。' }

Write-Host 'Windows 桥接已卸载。'
if ($result.rollback.changed) {
    if ($result.rollback.previousBinaryPath) { Write-Host '已恢复原有 T3 Provider。重新加载 T3 Code 后生效。' }
    else { Write-Host '已移除本次安装注册的 T3 Provider。重新加载 T3 Code 后生效。' }
}
if ($result.configRemoved) { Write-Host 'Windows 连接配置已删除。' }
Write-Host '如曾手动添加 ACP 入口，请从 ACP 客户端移除或改回原启动命令。'
