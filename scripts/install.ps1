<#
.SYNOPSIS
  GridSight Desktop installer for Windows.

.DESCRIPTION
  Downloads the latest GridSight Windows installer from GitHub Releases,
  strips the browser Mark-of-the-Web (Zone.Identifier) via Unblock-File to
  avoid unnecessary SmartScreen friction, and launches the per-user NSIS
  setup executable (no administrator privileges required) or MSI if requested.

.EXAMPLE
  irm https://raw.githubusercontent.com/NatLabRockies/GridSight/main/scripts/install.ps1 | iex

.EXAMPLE
  .\install.ps1 -Version v1.0.0 -Silent
#>
[CmdletBinding()]
param(
    [string]$Version = "latest",
    [string]$Repo = "NatLabRockies/GridSight",
    [switch]$UseMsi,
    [switch]$Silent,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Write-Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }

if ($Version -eq "latest") {
    $apiUrl = "https://api.github.com/repos/$Repo/releases/latest"
} else {
    $tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
    $apiUrl = "https://api.github.com/repos/$Repo/releases/tags/$tag"
}

Write-Step "Querying GitHub Releases ($Repo @ $Version)..."
$headers = @{
    "Accept"     = "application/vnd.github+json"
    "User-Agent" = "gridsight-installer"
}
$release = Invoke-RestMethod -Uri $apiUrl -Headers $headers
$releaseTag = $release.tag_name
if (-not $releaseTag) {
    throw "Could not determine release tag from $apiUrl"
}

$exeAsset = $release.assets | Where-Object { $_.name -like "*-setup.exe" -or $_.name -like "*.exe" } | Select-Object -First 1
$msiAsset = $release.assets | Where-Object { $_.name -like "*.msi" } | Select-Object -First 1

if ($UseMsi) {
    $asset = if ($msiAsset) { $msiAsset } else { $exeAsset }
} else {
    # Prefer per-user NSIS .exe (no admin/UAC required); fall back to .msi
    $asset = if ($exeAsset) { $exeAsset } else { $msiAsset }
}

if (-not $asset) {
    throw "No Windows .exe or .msi installer found in release $releaseTag."
}

$downloadUrl = $asset.browser_download_url
$fileName = $asset.name
Write-Step "Release:   $releaseTag"
Write-Step "Installer: $fileName"
Write-Step "URL:       $downloadUrl"

if ($DryRun) {
    Write-Step "Dry run complete - no files were downloaded or executed."
    return
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("gridsight-install-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
$installerPath = Join-Path $tmpDir $fileName

try {
    Write-Step "Downloading $fileName..."
    Invoke-WebRequest -Uri $downloadUrl -OutFile $installerPath -UseBasicParsing

    Write-Step "Unblocking downloaded installer (removing Mark-of-the-Web)..."
    try { Unblock-File -Path $installerPath -ErrorAction SilentlyContinue } catch {}

    if ($fileName.EndsWith(".msi", [System.StringComparison]::OrdinalIgnoreCase)) {
        $msiArgs = @("/i", "`"$installerPath`"")
        if ($Silent) { $msiArgs += "/qn" }
        Write-Step "Launching MSI installer..."
        $proc = Start-Process -FilePath "msiexec.exe" -ArgumentList $msiArgs -Wait -PassThru
    } else {
        $exeArgs = if ($Silent) { @("/S") } else { @() }
        Write-Step "Launching GridSight setup..."
        $proc = Start-Process -FilePath $installerPath -ArgumentList $exeArgs -Wait -PassThru
    }

    if ($proc.ExitCode -ne 0) {
        throw "Installer exited with code $($proc.ExitCode)."
    }
    Write-Step "GridSight $releaseTag installation complete!"
} finally {
    Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
