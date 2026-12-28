[CmdletBinding()]
param(
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$PluginName = 'agy-quota-advisor'
$RepoDir = (Resolve-Path -Path $PSScriptRoot).Path
$PluginsDir = Join-Path $env:USERPROFILE '.gemini\config\plugins'
$TargetDir = Join-Path $PluginsDir $PluginName

if ($Uninstall) {
    if (Test-Path -LiteralPath $TargetDir) {
        $item = Get-Item -LiteralPath $TargetDir -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            $item.Delete()
            Write-Host "Removed link: $TargetDir"
        } else {
            Write-Host "Skipped: $TargetDir exists and is not a link."
        }
    } else {
        Write-Host "No link found at $TargetDir; nothing removed."
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $PluginsDir)) {
    New-Item -ItemType Directory -Path $PluginsDir -Force | Out-Null
}

if (Test-Path -LiteralPath $TargetDir) {
    $existing = Get-Item -LiteralPath $TargetDir -Force
    if ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        $target = ($existing.Target | Select-Object -First 1)
        if ($target -eq $RepoDir) {
            Write-Host "Already linked: $TargetDir -> $RepoDir"
            exit 0
        }
        $existing.Delete()
    } else {
        throw "Error: $TargetDir already exists and is not a link."
    }
}

New-Item -ItemType Junction -Path $TargetDir -Target $RepoDir | Out-Null
Write-Host "Installed ${PluginName}: $TargetDir -> $RepoDir"
Write-Host "Enable it in Antigravity under Customizations / Plugins, then open 'Quota & Cost' from the side pane '+' menu."
