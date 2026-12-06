#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Registers TCGplayer POS in Chrome's ExtensionInstallForcelist policy on Windows.
.DESCRIPTION
  Idempotently appends the TCGplayer POS extension ID and GitHub Releases update_url
  to HKLM:\SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist without
  overwriting existing policy entries.
#>

param(
  [string]$ExtensionId = "miekgonajioafbnknaocdpkhiaegelal",
  [string]$UpdateUrl   = "https://github.com/deanproctor/tcg-pos/releases/latest/download/updates.xml"
)

$ErrorActionPreference = "Stop"
$RegPath = "HKLM:\SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist"
$Entry   = "$ExtensionId;$UpdateUrl"

if (-not (Test-Path $RegPath)) {
  New-Item -Path $RegPath -Force | Out-Null
}

$props = Get-ItemProperty -Path $RegPath
$existingNames = @()
foreach ($p in $props.PSObject.Properties) {
  if ($p.Name -match '^\d+$') {
    $existingNames += [int]$p.Name
    if ($p.Value -eq $Entry -or $p.Value -like "$ExtensionId;*") {
      Set-ItemProperty -Path $RegPath -Name $p.Name -Value $Entry -Type String
      Write-Host "Updated existing policy entry '$($p.Name)' -> $Entry"
      Write-Host "Open chrome://policy and click 'Reload policies' to apply."
      exit 0
    }
  }
}

$nextIndex = 1
while ($existingNames -contains $nextIndex) {
  $nextIndex++
}

New-ItemProperty -Path $RegPath -Name "$nextIndex" -Value $Entry -PropertyType String -Force | Out-Null
Write-Host "Added Chrome policy entry '$nextIndex' -> $Entry"
Write-Host "Open chrome://policy and click 'Reload policies' to apply."
Write-Host ""
Write-Host "NOTE: On standalone (non-domain-joined, non-MDM) Windows PCs, Chrome ignores"
Write-Host "off-store ExtensionInstallForcelist entries unless Chrome is enrolled in"
Write-Host "Chrome Enterprise Core (CloudManagementEnrollmentToken) or AD/Entra ID/Intune."
