#Requires -Version 5.1
<#
.SYNOPSIS
Preview updates to installed Brain skills, rules and hooks on Windows and WSL.
.DESCRIPTION
Run from an extracted package or checkout. Pass -Apply to write changes.
Existing MCP connections stay in place. Pass -SkipWsl for Windows only.
#>
[CmdletBinding()]
param(
    [switch] $Apply,
    [switch] $SkipWsl
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    throw 'Run this wrapper in Windows PowerShell. On Linux use node scripts/brain-connect.mjs --agent all --refresh.'
}

$installer = Join-Path -Path $PSScriptRoot -ChildPath 'brain-connect.mjs'
$templates = Join-Path -Path $PSScriptRoot -ChildPath '..\integrations\universal-skill.md'
if (!(Test-Path -LiteralPath $installer -PathType Leaf) -or !(Test-Path -LiteralPath $templates -PathType Leaf)) {
    throw 'Extract the full package before running this script. Keep scripts and integrations together.'
}
$node = Get-Command -Name node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$node) {
    throw 'Windows Node.js is missing from PATH. Install Node.js 22 or newer and reopen PowerShell.'
}

$options = @('--agent', 'all', '--refresh')
if ($Apply) {
    $options += '--apply'
} else {
    Write-Host 'Preview only. Run again with -Apply to write updates.'
}

Write-Host 'Checking Windows agents...'
& $node.Source $installer @options
if ($LASTEXITCODE -ne 0) {
    throw "Windows refresh failed (exit $LASTEXITCODE). Check the installer output above."
}

if ($SkipWsl) { return }
$wsl = Get-Command -Name wsl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$wsl) {
    Write-Host 'WSL is unavailable. Skipping Ubuntu-24.04.'
    return
}

# Some wsl.exe versions emit UTF-16 with embedded NULs in a PowerShell pipeline.
$distributions = & $wsl.Source --list --quiet
if ($LASTEXITCODE -ne 0) {
    Write-Warning 'Could not list WSL distributions. Skipping Ubuntu-24.04. Check wsl.exe --list --verbose.'
    return
}
$names = foreach ($line in $distributions) { $line.Replace("`0", '').Trim() }
if ($names -notcontains 'Ubuntu-24.04') {
    Write-Host 'Ubuntu-24.04 is absent. Skipping WSL.'
    return
}

Write-Host 'Checking Ubuntu-24.04 agents...'
& $wsl.Source --distribution Ubuntu-24.04 --cd $PSScriptRoot --exec node ./brain-connect.mjs @options
if ($LASTEXITCODE -ne 0) {
    throw "Ubuntu-24.04 refresh failed (exit $LASTEXITCODE). Check package access and wsl.exe -d Ubuntu-24.04 --exec node --version. Windows already ran. Use -SkipWsl for Windows only."
}
