$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Resolve-Path (Join-Path $ScriptDir "..")
$TargetBat = Join-Path $RootDir "start-pilotryai-tray.bat"
$StartupDir = [Environment]::GetFolderPath("Startup")
$ShortcutPath = Join-Path $StartupDir "PilotryAIAgent.lnk"

foreach ($legacy in @("SoloCommandAgent.lnk")) {
    $LegacyPath = Join-Path $StartupDir $legacy
    if (Test-Path $LegacyPath) {
        Remove-Item $LegacyPath -Force
    }
}

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = $TargetBat
$Shortcut.WorkingDirectory = $RootDir.Path
$Shortcut.WindowStyle = 7
$Shortcut.Description = "PilotryAI Always-On AI Agent"
$Shortcut.Save()

Write-Host "PilotryAI will now start automatically when you sign into Windows." -ForegroundColor Green
Write-Host "Shortcut created at: $ShortcutPath"
