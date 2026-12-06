#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Removes TCGplayer POS from Chrome's ExtensionInstallForcelist policy on Windows.
#>

param(
  [string]$ExtensionId = "miekgonajioafbnknaocdpkhiaegelal"
)

$ErrorActionPreference = "Stop"
$RegPath = "HKLM:\SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist"

if (-not (Test-Path $RegPath)) {
  Write-Host "Policy key not found; nothing to remove."
  exit 0
}

$removed = 0
$props = Get-ItemProperty -Path $RegPath
foreach ($p in $props.PSObject.Properties) {
  if ($p.Name -match '^\d+$' -and $p.Value -like "$ExtensionId;*") {
    Remove-ItemProperty -Path $RegPath -Name $p.Name
    Write-Host "Removed Chrome policy entry '$($p.Name)' ($($p.Value))"
    $removed++
  }
}

if ($removed -eq 0) {
  Write-Host "No ExtensionInstallForcelist entry found for $ExtensionId."
} else {
  Write-Host "Open chrome://policy and click 'Reload policies' to apply."
}
