param(
    [string]$ProfileDir = "AgentDev",
    [string]$UserDataDir = "$env:LocalAppData\Google\Chrome\User Data"
)

$candidates = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
)

$chromeExe = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chromeExe) {
    Write-Error "Google Chrome executable not found in standard installation paths."
    exit 1
}

Write-Host "Launching Chrome ($ProfileDir) with --silent-debugger-extension-api..."
Start-Process -FilePath $chromeExe -ArgumentList @(
    "--user-data-dir=`"$UserDataDir`"",
    "--profile-directory=`"$ProfileDir`"",
    "--silent-debugger-extension-api"
)
