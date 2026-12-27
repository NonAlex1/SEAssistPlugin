# SE Assist for Outlook — Windows installer
# Run in PowerShell as your normal user (no admin required for most steps):
#   irm https://raw.githubusercontent.com/NonAlex1/SEAssistPlugin/main/install.ps1 | iex

#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$REPO     = "NonAlex1/SEAssistPlugin"
$RAW      = "https://raw.githubusercontent.com/$REPO/main"
$INSTALL  = "$env:USERPROFILE\.seassist"
$LOGS     = "$INSTALL\logs"
$TASK     = "SE Assist Proxy"
$MANIFEST = "$env:USERPROFILE\Downloads\seassist-manifest.xml"

function Write-OK  { param($msg) Write-Host "[OK] $msg" -ForegroundColor Green }
function Write-Warn{ param($msg) Write-Host "[!]  $msg" -ForegroundColor Yellow }
function Write-Err { param($msg) Write-Host "[X]  $msg" -ForegroundColor Red; exit 1 }

Write-Host ""
Write-Host "================================================" -ForegroundColor Cyan
Write-Host "  SE Assist for Outlook - Windows installer"     -ForegroundColor Cyan
Write-Host "================================================" -ForegroundColor Cyan
Write-Host ""

# ── Execution policy ─────────────────────────────────────────────────────────
# Always unlock the current process first (required so npm.ps1 / npx.ps1 can
# run inside this very session, regardless of machine/user scope settings).
Set-ExecutionPolicy RemoteSigned -Scope Process -Force

$policy = Get-ExecutionPolicy -Scope CurrentUser
if ($policy -in 'Restricted', 'Undefined') {
    Write-Warn "Setting PowerShell execution policy to RemoteSigned for current user..."
    Set-ExecutionPolicy RemoteSigned -Scope CurrentUser -Force
}

# ── Helper: refresh PATH from registry ───────────────────────────────────────
function Refresh-Path {
    $env:PATH = [System.Environment]::GetEnvironmentVariable('PATH','Machine') + ';' +
                [System.Environment]::GetEnvironmentVariable('PATH','User')
}

# ── 1. Node.js ────────────────────────────────────────────────────────────────
Refresh-Path
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Warn "Node.js not found — installing via winget (user scope, no admin required)..."
    # --scope user installs to %LOCALAPPDATA%\Programs — no admin needed.
    winget install --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements -e --scope user
    Refresh-Path
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Err @"
Node.js install failed.
If you do not have administrator rights, ask IT to install Node.js LTS, then re-run this script.
Download: https://nodejs.org
"@
    }
}
Write-OK "Node.js: $(node --version)"

# ── 2. Salesforce CLI ─────────────────────────────────────────────────────────
Refresh-Path
if (-not (Get-Command sf -ErrorAction SilentlyContinue)) {
    Write-Warn "Salesforce CLI not found — installing via npm (user scope, no admin required)..."
    # Use an explicit user-writable prefix (%APPDATA%\npm) so this works even
    # when Node itself was installed system-wide in Program Files.
    $npmGlobal = "$env:APPDATA\npm"
    New-Item -ItemType Directory -Force -Path $npmGlobal | Out-Null
    npm install -g @salesforce/cli --prefix $npmGlobal --silent
    # Ensure the user npm bin dir is on PATH for this session
    if ($env:PATH -notlike "*$npmGlobal*") { $env:PATH = "$npmGlobal;$env:PATH" }
    Refresh-Path
    if (-not (Get-Command sf -ErrorAction SilentlyContinue)) {
        Write-Err "Salesforce CLI install failed. Install manually from https://developer.salesforce.com/tools/salesforcecli then re-run."
    }
}
Write-OK "Salesforce CLI: $(sf --version 2>$null | Select-Object -First 1)"

# ── 3. Download proxy files ───────────────────────────────────────────────────
Write-OK "Installing proxy to $INSTALL ..."
New-Item -ItemType Directory -Force -Path $INSTALL | Out-Null
New-Item -ItemType Directory -Force -Path $LOGS    | Out-Null

# Stop the task first, otherwise its launcher would restart the proxy.
Stop-ScheduledTask -TaskName $TASK -ErrorAction SilentlyContinue

# Kill any running proxy node.exe before overwriting files.
# wscript.exe launches node as a detached process; Stop-ScheduledTask does
# not reach it. Overwriting server.js while node has it open can produce a
# corrupted file on Windows.
Get-Process -Name "node" -ErrorAction SilentlyContinue | ForEach-Object {
    $cmdline = (Get-WmiObject Win32_Process -Filter "ProcessId=$($_.Id)" `
                    -ErrorAction SilentlyContinue).CommandLine
    if ($cmdline -like "*server.js*" -and $cmdline -like "*.seassist*") {
        Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        Write-Warn "Stopped running proxy process (PID $($_.Id))."
    }
}
Start-Sleep -Milliseconds 500

Invoke-WebRequest "$RAW/proxy/server.js"    -OutFile "$INSTALL\server.js"    -UseBasicParsing
Invoke-WebRequest "$RAW/proxy/package.json" -OutFile "$INSTALL\package.json" -UseBasicParsing

# ── 4. npm install ────────────────────────────────────────────────────────────
Write-OK "Installing proxy dependencies..."
Push-Location $INSTALL
npm install --silent
Pop-Location

# ── 5. Certificate ────────────────────────────────────────────────────────────
# Created on this PC and trusted for this user only. Skipped if already done.
Write-Warn "Creating this PC's certificate. Click Yes if Windows asks you to trust it."
& node "$INSTALL\server.js" --setup-cert
if ($LASTEXITCODE -ne 0) {
    Write-Err "The certificate was not trusted. Run the installer again and click Yes. If your company blocks this, contact IT."
}
Write-OK "Certificate trusted."

# ── 6. Scheduled Task (auto-start on login) ───────────────────────────────────
$nodePath = (Get-Command node).Source

# Write a tiny VBScript launcher — wscript.exe is a GUI subsystem host so it
# never creates a console window or taskbar button.  Shell.Run with style 0
# makes the child process (node) fully invisible too.  The script waits for node
# and starts it again when it exits (e.g. after a self-update).
# Use ASCII (no BOM) — VBScript compilation fails on UTF-8 BOM.
$vbsPath = "$INSTALL\run-proxy.vbs"
$vbsLines = @(
    'Set sh = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'cmd = Chr(34) & WScript.Arguments(0) & Chr(34) & " " & Chr(34) & WScript.Arguments(1) & Chr(34)',
    'Do While fso.FileExists(WScript.Arguments(1))',
    '    sh.Run cmd, 0, True',
    '    WScript.Sleep 5000',
    'Loop'
)
[System.IO.File]::WriteAllLines($vbsPath, $vbsLines, [System.Text.Encoding]::ASCII)

# Remove old task if present.
# This can fail with Access Denied (0x80070005) if the task was previously
# created under a different account or with elevation — catch and continue.
if (Get-ScheduledTask -TaskName $TASK -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TASK -ErrorAction SilentlyContinue
    try {
        Unregister-ScheduledTask -TaskName $TASK -Confirm:$false -ErrorAction Stop
    } catch {
        Write-Warn "Could not remove old task (owned by another account). Will try to overwrite it..."
    }
}

# Launch via wscript.exe → VBS → node (completely hidden, no taskbar entry)
$action   = New-ScheduledTaskAction `
                -Execute "wscript.exe" `
                -Argument "`"$vbsPath`" `"$nodePath`" `"$INSTALL\server.js`"" `
                -WorkingDirectory $INSTALL

$trigger  = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

$settings = New-ScheduledTaskSettingsSet `
                -ExecutionTimeLimit 0 `
                -RestartCount 3 `
                -RestartInterval (New-TimeSpan -Minutes 1) `
                -StartWhenAvailable

$principal = New-ScheduledTaskPrincipal `
                -UserId $env:USERNAME `
                -LogonType Interactive `
                -RunLevel Limited

try {
    Register-ScheduledTask `
        -TaskName  $TASK `
        -Action    $action `
        -Trigger   $trigger `
        -Settings  $settings `
        -Principal $principal `
        -Force -ErrorAction Stop | Out-Null
} catch {
    Write-Warn @"
Could not register the scheduled task (HRESULT: $($_.Exception.HResult)).
The existing task may be owned by an Administrator account.

To fix this, ask IT or run once as Administrator:
  Unregister-ScheduledTask -TaskName '$TASK' -Confirm:`$false

Then re-run this installer as your normal user.
Alternatively, open Task Scheduler, delete '$TASK', and re-run.
"@
    exit 1
}

# Start it now without waiting for next login
Start-ScheduledTask -TaskName $TASK
Write-OK "Proxy task registered — will auto-start on every login."

# Wait for proxy to come up
Start-Sleep -Seconds 3
try {
    $resp = Invoke-RestMethod -Uri "https://127.0.0.1:3002/api/health" -Method GET
    if ($resp.ok) { Write-OK "Proxy is running at https://127.0.0.1:3002" }
} catch {
    Write-Warn "Proxy may still be starting. Check logs: $LOGS\proxy.log"
}

# ── 7. Download manifest ──────────────────────────────────────────────────────
Invoke-WebRequest "https://nonalex1.github.io/SEAssistPlugin/manifest.xml" -OutFile $MANIFEST -UseBasicParsing
Write-OK "Manifest saved to $MANIFEST"

# ── Done ──────────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "================================================" -ForegroundColor Green
Write-Host "  Installation complete!" -ForegroundColor Green
Write-Host "================================================" -ForegroundColor Green
Write-Host ""
Write-Host "  Next step - add the add-in to Outlook."
Write-Host "  Choose whichever option works for you:"
Write-Host ""
Write-Host "  -- Option A: Add from URL (try this first) --" -ForegroundColor Cyan
Write-Host "  1. Open Outlook (desktop or outlook.office.com)"
Write-Host "  2. Click  Get Add-ins -> My Add-ins"
Write-Host "     -> Add a custom add-in -> Add from URL"
Write-Host "  3. Paste:"
Write-Host ""
Write-Host "     https://nonalex1.github.io/SEAssistPlugin/manifest.xml" -ForegroundColor Yellow
Write-Host ""
Write-Host "  -- Option B: Add from file (if URL is grayed out) --" -ForegroundColor Cyan
Write-Host "  1. Open Outlook (desktop or outlook.office.com)"
Write-Host "  2. Click  Get Add-ins -> My Add-ins"
Write-Host "     -> Add a custom add-in -> Add from file"
Write-Host "  3. Select the manifest saved to your Downloads:"
Write-Host ""
Write-Host "     $MANIFEST" -ForegroundColor Yellow
Write-Host ""
Write-Host "  -----------------------------------------------"
Write-Host "  Once installed, the 'Create SE Assist' button"
Write-Host "  will appear in your email and calendar ribbon."
Write-Host ""
Write-Host "  Logs:       $LOGS\proxy.log"
Write-Host "  To uninstall: irm $RAW/uninstall.ps1 | iex"
Write-Host ""
