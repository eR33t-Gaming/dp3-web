<#
.SYNOPSIS
  Creates a Windows Desktop (.lnk) shortcut for the DP3: Repainted Standalone Desktop Client.
.DESCRIPTION
  Strictly typed PowerShell shortcut builder with -DryRun support. Uses WScript.Shell directly
  with zero Invoke-Expression or string interpolation execution.
#>
[CmdletBinding()]
param(
  [string]$ShortcutPath = '',
  [string]$TargetPath = '',
  [string]$WorkingDirectory = '',
  [string]$Arguments = 'live',
  [string]$Description = 'DP3: Repainted — Standalone Desktop Client (play.er33t.com)',
  [string]$Name = 'DP3 Repainted',
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-SafeParam([string]$Value, [string]$Label) {
  if ($Value -match '[\x00-\x1f\x7f]') {
    throw "$Label contains forbidden control characters."
  }
  if ($Value -match '["''`$;&|<>%^]') {
    throw "$Label contains forbidden shell metacharacters."
  }
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
if ([string]::IsNullOrWhiteSpace($WorkingDirectory)) {
  $WorkingDirectory = $repoRoot
}
if ([string]::IsNullOrWhiteSpace($TargetPath)) {
  $TargetPath = Join-Path $repoRoot 'apps\desktop\bin\dp3-desktop.cmd'
}
if ([string]::IsNullOrWhiteSpace($ShortcutPath)) {
  if ($Name -notmatch '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$' -or $Name.Contains('..')) {
    throw "Invalid shortcut name '$Name'."
  }
  $desktopDir = [Environment]::GetFolderPath('Desktop')
  if ([string]::IsNullOrWhiteSpace($desktopDir)) {
    $desktopDir = Join-Path $env:USERPROFILE 'Desktop'
  }
  $ShortcutPath = Join-Path $desktopDir ($Name + '.lnk')
}

Assert-SafeParam $ShortcutPath 'ShortcutPath'
Assert-SafeParam $TargetPath 'TargetPath'
Assert-SafeParam $WorkingDirectory 'WorkingDirectory'
Assert-SafeParam $Arguments 'Arguments'
Assert-SafeParam $Description 'Description'

if (-not $ShortcutPath.EndsWith('.lnk', [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "ShortcutPath must end with .lnk: $ShortcutPath"
}

$result = [ordered]@{
  ok               = $true
  dryRun           = [bool]$DryRun
  created          = $false
  shortcutPath     = $ShortcutPath
  targetPath       = $TargetPath
  workingDirectory = $WorkingDirectory
  arguments        = $Arguments
  description      = $Description
}

if ($DryRun) {
  $result | ConvertTo-Json -Depth 4
  exit 0
}

$parentDir = Split-Path -Parent $ShortcutPath
if ($parentDir -and -not (Test-Path -LiteralPath $parentDir)) {
  New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
}

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($ShortcutPath)
$shortcut.TargetPath = $TargetPath
$shortcut.WorkingDirectory = $WorkingDirectory
$shortcut.Arguments = $Arguments
$shortcut.Description = $Description
$shortcut.WindowStyle = 7
$shortcut.Save()

$result.created = $true
$result | ConvertTo-Json -Depth 4
