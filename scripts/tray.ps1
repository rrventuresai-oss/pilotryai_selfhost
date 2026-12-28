Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Resolve-Path (Join-Path $ScriptDir "..")
$PidFile = Join-Path $RootDir "data\pid.json"
$ConfigFile = Join-Path $RootDir "data\config.json"

function Get-HarnessPort {
    if (Test-Path $ConfigFile) {
        try {
            $cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json
            if ($cfg.port) { return [int]$cfg.port }
        } catch {}
    }
    return 4789
}

$Port = Get-HarnessPort
$BaseUrl = "http://127.0.0.1:$Port"

function Test-AgentRunning {
    try {
        $resp = Invoke-RestMethod -Uri "$BaseUrl/api/status" -TimeoutSec 2 -ErrorAction Stop
        return $resp
    } catch {
        return $null
    }
}

function Start-AgentProcess {
    if (Test-AgentRunning) { return }
    $supervisorPath = Join-Path $RootDir "src\supervisor.js"
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "node"
    $psi.Arguments = "`"$supervisorPath`""
    $psi.WorkingDirectory = $RootDir.Path
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $psi.CreateNoWindow = $true
    $psi.UseShellExecute = $false
    [System.Diagnostics.Process]::Start($psi) | Out-Null
}

function Stop-AgentProcess {
    if (Test-Path $PidFile) {
        try {
            $pids = Get-Content $PidFile -Raw | ConvertFrom-Json
            if ($pids.serverPid) { Stop-Process -Id $pids.serverPid -Force -ErrorAction SilentlyContinue }
            if ($pids.supervisorPid) { Stop-Process -Id $pids.supervisorPid -Force -ErrorAction SilentlyContinue }
        } catch {}
        Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    }
}

Start-AgentProcess

$NotifyIcon = New-Object System.Windows.Forms.NotifyIcon
$NotifyIcon.Icon = [System.Drawing.SystemIcons]::Application
$NotifyIcon.Text = "PilotryAI"
$NotifyIcon.Visible = $true

$Menu = New-Object System.Windows.Forms.ContextMenuStrip

$OpenItem = $Menu.Items.Add("Open PilotryAI Dashboard")
$OpenItem.Add_Click({
    Start-AgentProcess
    Start-Process $BaseUrl
})

$StatusItem = $Menu.Items.Add("Check Status")
$StatusItem.Add_Click({
    $st = Test-AgentRunning
    if ($st) {
        $mode = if ($st.alwaysOnEnabled) { "Always-On Active" } else { "Paused" }
        $bizCount = if ($st.businesses) { $st.businesses.Count } else { 1 }
        [System.Windows.Forms.MessageBox]::Show(
            "PilotryAI is running!`nMode: $mode`nBusinesses: $bizCount`nPlugins: $($st.pluginCount)`nMCP Servers: $($st.mcpConnectedCount)`nOpen Missions: $($st.openMissionCount)",
            "PilotryAI Status",
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Information
        ) | Out-Null
    } else {
        [System.Windows.Forms.MessageBox]::Show(
            "PilotryAI is starting up or stopped. Click 'Open PilotryAI Dashboard' or 'Restart Agent'.",
            "PilotryAI Status",
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Warning
        ) | Out-Null
    }
})

$ToggleItem = $Menu.Items.Add("Pause / Resume Always-On")
$ToggleItem.Add_Click({
    try {
        $res = Invoke-RestMethod -Uri "$BaseUrl/api/always-on/toggle" -Method Post -ContentType "application/json" -Body "{}" -TimeoutSec 4
        $NotifyIcon.ShowBalloonTip(3000, "PilotryAI", $res.message, [System.Windows.Forms.ToolTipIcon]::Info)
    } catch {
        $NotifyIcon.ShowBalloonTip(3000, "PilotryAI", "Could not reach the running agent yet.", [System.Windows.Forms.ToolTipIcon]::Warning)
    }
})

$RestartItem = $Menu.Items.Add("Restart PilotryAI")
$RestartItem.Add_Click({
    Stop-AgentProcess
    Start-Sleep -Milliseconds 600
    Start-AgentProcess
    $NotifyIcon.ShowBalloonTip(3000, "PilotryAI", "Restarted PilotryAI in the background.", [System.Windows.Forms.ToolTipIcon]::Info)
})

$Menu.Items.Add("-") | Out-Null

$QuitItem = $Menu.Items.Add("Quit PilotryAI")
$QuitItem.Add_Click({
    Stop-AgentProcess
    $NotifyIcon.Visible = $false
    $NotifyIcon.Dispose()
    [System.Windows.Forms.Application]::Exit()
})

$NotifyIcon.ContextMenuStrip = $Menu
$NotifyIcon.Add_DoubleClick({
    Start-AgentProcess
    Start-Process $BaseUrl
})

$NotifyIcon.ShowBalloonTip(3000, "PilotryAI", "Running in the background. Double-click this icon to open your dashboard.", [System.Windows.Forms.ToolTipIcon]::Info)

[System.Windows.Forms.Application]::Run()
