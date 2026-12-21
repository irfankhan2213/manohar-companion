@echo off
title Install Manohar Tally Sync Agent - 24/7 Cloud Background Service
color 0B
cd /d "%~dp0"

:: 0. Check for Administrator privileges and auto-elevate via UAC if needed
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [INFO] Requesting Administrator privileges to register system background service...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process cmd -ArgumentList '/c \"\"%~f0\"\"' -Verb RunAs"
    exit /b
)

echo =====================================================================
echo    Installing Manohar Tally Sync Agent (24/7 Automated Cloud Service)
echo =====================================================================
echo.

:: 1. Verify files exist
if not exist "%~dp0watchdog.bat" (
    echo [ERROR] watchdog.bat not found in "%~dp0".
    pause
    exit /b 1
)

:: 2. Register Windows Scheduled Task in interactive user session (ensures Tally localhost XML access works identically to desktop)
echo [1/3] Registering Windows Scheduled Task for Auto-Start on User Logon...
set "VBS_PATH=%~dp0run-silent.vbs"

schtasks /create /tn "ManoharTallySyncAgent" /tr "wscript.exe \"%VBS_PATH%\"" /sc onlogon /rl highest /f >nul 2>&1
if %errorlevel% neq 0 (
    schtasks /create /tn "ManoharTallySyncAgent" /tr "wscript.exe \"%VBS_PATH%\"" /sc onlogon /f >nul 2>&1
)

if %errorlevel% equ 0 (
    echo [OK] Windows Scheduled Task registered successfully!
) else (
    echo [NOTE] Scheduled task creation skipped (insufficient permissions). Using Startup folder.
)

:: 3. Double-layer redundancy: Also install in Windows Startup folder
echo [2/3] Adding shortcut to Windows Startup folder...
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT_PATH=%STARTUP_DIR%\ManoharTallySync.lnk"
set "AGENT_DIR=%~dp0"
if exist "%STARTUP_DIR%" (
    if exist "%STARTUP_DIR%\ManoharTallySync.vbs" del /f /q "%STARTUP_DIR%\ManoharTallySync.vbs" >nul 2>&1
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut($env:SHORTCUT_PATH); $s.TargetPath = $env:VBS_PATH; $s.WorkingDirectory = $env:AGENT_DIR; $s.Save()" >nul 2>&1
    if exist "%SHORTCUT_PATH%" (
        echo [OK] Startup shortcut created in Windows Startup folder!
    ) else (
        echo [NOTE] Startup shortcut creation skipped.
    )
)

:: 4. Stop any previous agent/watchdog instance and launch fresh background watchdog
echo [3/3] Starting background sync agent right now...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*watchdog.bat*' -or $_.CommandLine -like '*run-silent.vbs*' -or $_.CommandLine -like '*tally-agent.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
wscript.exe "%VBS_PATH%"

echo.
echo =====================================================================
echo  [SUCCESS] Manohar Tally Sync Agent is now fully automated!
echo =====================================================================
echo  - It runs 24/7 silently in the background (no popup windows).
echo  - It auto-starts whenever Windows boots up or restarts.
echo  - If it ever shuts down or crashes, the watchdog restarts it in 5s.
echo  - Live status and logs are saved to: "%~dp0agent.log"
echo.
pause
