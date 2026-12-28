$StartupDir = [Environment]::GetFolderPath("Startup")
$Removed = $false

foreach ($name in @("PilotryAIAgent.lnk", "SoloCommandAgent.lnk")) {
    $ShortcutPath = Join-Path $StartupDir $name
    if (Test-Path $ShortcutPath) {
        Remove-Item $ShortcutPath -Force
        Write-Host "Removed $name from Windows Startup." -ForegroundColor Green
        $Removed = $true
    }
}

if (-not $Removed) {
    Write-Host "PilotryAI was not installed in Windows Startup." -ForegroundColor Yellow
}
