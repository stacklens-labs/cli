# Stacklens CLI installer for Windows: no Node.js needed.
#
#   irm https://stacklens.ai/install.ps1 | iex
#
# Downloads the Windows build, checks its SHA-256 against checksums.txt, installs it into
# %LOCALAPPDATA%\stacklens\bin, adds that folder to your user PATH and runs `stacklens init`.
#
# Environment:
#   STACKLENS_VERSION         a version to install (default: the latest)
#   STACKLENS_INSTALL_DIR     where the binary goes (default: %LOCALAPPDATA%\stacklens\bin)
#   STACKLENS_NO_MODIFY_PATH  1 = do not add the install directory to your user PATH
#   STACKLENS_NO_INIT         1 = install only, do not run `stacklens init`
#   STACKLENS_DOWNLOAD_URL    a mirror with <url>/latest.txt and <url>/v<version>/<file>
#                             (default: the GitHub releases of stacklens-labs/stacklens-cli)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Builds come from the GitHub releases of the open-source repo; a release carries latest.txt.
$Releases = "https://github.com/stacklens-labs/stacklens-cli/releases"
if ($env:STACKLENS_DOWNLOAD_URL) { $Base = $env:STACKLENS_DOWNLOAD_URL.TrimEnd("/"); $Latest = "$Base/latest.txt" }
else { $Base = "$Releases/download"; $Latest = "$Releases/latest/download/latest.txt" }
$InstallDir = if ($env:STACKLENS_INSTALL_DIR) { $env:STACKLENS_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "stacklens\bin" }

function Fail($msg) { Write-Host "error $msg" -ForegroundColor Red; throw $msg }

if (-not [Environment]::Is64BitOperatingSystem) { Fail "A 64-bit Windows is needed. Or install Node.js 18+ and run: npm i -g @stacklens/cli" }

$Tmp = Join-Path ([IO.Path]::GetTempPath()) ("stacklens-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $Tmp | Out-Null
try {
  $Version = $env:STACKLENS_VERSION
  if (-not $Version) {
    # A file, not Invoke-RestMethod: GitHub serves release assets as application/octet-stream.
    Invoke-WebRequest -UseBasicParsing $Latest -OutFile (Join-Path $Tmp "latest.txt")
    $Version = (Get-Content -Raw (Join-Path $Tmp "latest.txt")).Trim()
  }
  $Version = $Version.TrimStart("v")
  if ($Version -notmatch '^[0-9A-Za-z.\-]+$') { Fail "Unexpected version: $Version" }

  $File = "stacklens-windows-x64.zip"
  Write-Host "Downloading stacklens $Version for windows-x64..."
  Invoke-WebRequest -UseBasicParsing "$Base/v$Version/$File" -OutFile (Join-Path $Tmp $File)
  Invoke-WebRequest -UseBasicParsing "$Base/v$Version/checksums.txt" -OutFile (Join-Path $Tmp "checksums.txt")

  $Want = (Get-Content (Join-Path $Tmp "checksums.txt") | Where-Object { ($_ -split '\s+')[1] -eq $File } | ForEach-Object { ($_ -split '\s+')[0] }) | Select-Object -First 1
  if (-not $Want) { Fail "checksums.txt has no line for $File." }
  $Got = (Get-FileHash -Algorithm SHA256 (Join-Path $Tmp $File)).Hash.ToLower()
  if ($Want.ToLower() -ne $Got) { Fail "Checksum mismatch for $File (expected $Want, got $Got). Nothing was installed." }

  Expand-Archive -Path (Join-Path $Tmp $File) -DestinationPath $Tmp -Force
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $Bin = Join-Path $InstallDir "stacklens.exe"
  Move-Item -Force (Join-Path $Tmp "stacklens.exe") $Bin
  & $Bin --version | Out-Null
  Write-Host "Installed stacklens $Version to $Bin" -ForegroundColor Green
} finally {
  Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
}

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not (($UserPath -split ';') -contains $InstallDir)) {
  if ($env:STACKLENS_NO_MODIFY_PATH -eq "1") {
    Write-Host "Add $InstallDir to your PATH to run stacklens by name."
  } else {
    [Environment]::SetEnvironmentVariable("Path", ($(if ($UserPath) { "$UserPath;" } else { "" }) + $InstallDir), "User")
    Write-Host "Added $InstallDir to your user PATH. Open a new terminal to run stacklens by name."
  }
  $env:Path = "$env:Path;$InstallDir"
}

if ($env:STACKLENS_NO_INIT -ne "1") {
  Write-Host ""
  & $Bin init
}
