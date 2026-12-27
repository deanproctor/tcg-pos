#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Registers TCGplayer POS in Chrome's ExtensionInstallForcelist policy on Windows.
.DESCRIPTION
  Idempotently appends the TCGplayer POS extension ID and Chrome Web Store update URL
  to HKLM:\SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist without
  overwriting existing policy entries.
#>

param(
  [string]$ExtensionId = "glhoikjljdbpjnemacmfimajnfhdnoeg",
  [string]$UpdateUrl   = "https://clients2.google.com/service/update2/crx"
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
Write-Host "NOTE: Unmanaged standalone Windows PCs can install directly via the Chrome Web Store"
Write-Host "Unlisted link without requiring Enterprise policy or Chrome Enterprise Core."
