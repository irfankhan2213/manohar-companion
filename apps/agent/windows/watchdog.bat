@echo off
title Manohar Tally Sync Agent - 24/7 Watchdog Supervisor
cd /d "%~dp0"

:: 1. Locate Node.js executable
if exist "%~dp0node.exe" (
    set "NODE_BIN=%~dp0node.exe"
) else (
    set "NODE_BIN=node"
)

echo =====================================================================
echo  MANOHAR TALLY SYNC AGENT - 24/7 WATCHDOG SUPERVISOR
echo =====================================================================
echo  Supervising Tally Sync Agent daemon (Auto-Restart Enabled).
echo  Detailed output is logged to: agent.log
echo  Press Ctrl+C in this window to stop.
echo =====================================================================
echo.

echo ===================================================================== >> "%~dp0agent.log"
echo [%date% %time%] Watchdog Supervisor Started (Auto-Restart Enabled) >> "%~dp0agent.log"
echo ===================================================================== >> "%~dp0agent.log"

set CRASH_COUNT=0
set ROLLED_BACK=0

:LOOP
:: Rotate agent.log if it grows larger than 5 MB
if exist "%~dp0agent.log" (
    for %%F in ("%~dp0agent.log") do if %%~zF gtr 5242880 (
        move /y "%~dp0agent.log" "%~dp0agent.log.old" >nul 2>&1
    )
)
set "START_TIME=%time: =0%"
echo [%date% %time%] Launching Tally Sync Agent daemon...
echo [%date% %time%] Launching Tally Sync Agent daemon... >> "%~dp0agent.log"

:: Run the agent and redirect all output and errors to agent.log
"%NODE_BIN%" tally-agent.mjs start >> "%~dp0agent.log" 2>&1
set EXIT_CODE=%errorlevel%

:: Exit code 42: intentional OTA update or remote restart - restart immediately!
if "%EXIT_CODE%"=="42" (
    echo [%date% %time%] [OTA] Agent updated successfully. Restarting daemon immediately... >> "%~dp0agent.log"
    set CRASH_COUNT=0
    set ROLLED_BACK=0
    goto LOOP
)

:: Exit code 43: another agent instance already holds agent.lock - exit cleanly without rollback/spin
if "%EXIT_CODE%"=="43" (
    echo [%date% %time%] [INFO] Another Manohar Tally Sync Agent instance is already running. Watchdog exiting cleanly. >> "%~dp0agent.log"
    exit /b 0
)

if "%EXIT_CODE%"=="0" (
    set CRASH_COUNT=0
    set ROLLED_BACK=0
    echo [%date% %time%] Agent stopped cleanly (Exit Code: 0). Restarting in 5 seconds... >> "%~dp0agent.log"
    timeout /t 5 /nobreak >nul 2>&1
    if errorlevel 1 ping 127.0.0.1 -n 6 >nul
    goto LOOP
)

:: Calculate runtime duration safely across Windows time locales to reset crash counter if stable (> 60s)
set "END_TIME=%time: =0%"
set T1=0
set T2=0
set RUNTIME=0
for /f "tokens=1-3 delims=:., " %%a in ("%START_TIME%") do (
    set /a "T1=(((1%%a-100)*3600)+((1%%b-100)*60)+(1%%c-100))" 2>nul
)
for /f "tokens=1-3 delims=:., " %%a in ("%END_TIME%") do (
    set /a "T2=(((1%%a-100)*3600)+((1%%b-100)*60)+(1%%c-100))" 2>nul
)
set /a "RUNTIME=T2-T1" 2>nul
if %RUNTIME% lss 0 set /a "RUNTIME+=86400" 2>nul
if %RUNTIME% gtr 60 (
    set CRASH_COUNT=0
    set ROLLED_BACK=0
)

set /a CRASH_COUNT+=1
echo [%date% %time%] [WARNING] Agent process stopped (Exit Code: %EXIT_CODE%, Run Time: %RUNTIME%s, Crash Count: %CRASH_COUNT%). >> "%~dp0agent.log"

:: Boot-crash loop protection: if 3 rapid crashes occur, roll back once to backup bundle
if %CRASH_COUNT% geq 3 (
    if not "%ROLLED_BACK%"=="1" (
        if exist "%~dp0tally-agent.mjs.bak" (
            echo [%date% %time%] [CRITICAL] Bad bundle detected. Rolling back to tally-agent.mjs.bak... >> "%~dp0agent.log"
            copy /y "%~dp0tally-agent.mjs.bak" "%~dp0tally-agent.mjs" >nul 2>&1
            move /y "%~dp0tally-agent.mjs.bak" "%~dp0tally-agent.mjs.bak.restored" >nul 2>&1
            set CRASH_COUNT=0
            set ROLLED_BACK=1
            echo [%date% %time%] [INFO] Rollback completed. Restarting daemon in 5 seconds... >> "%~dp0agent.log"
            timeout /t 5 /nobreak >nul 2>&1
            if errorlevel 1 ping 127.0.0.1 -n 6 >nul
            goto LOOP
        ) else (
            echo [%date% %time%] [CRITICAL] Rapid crash detected (%CRASH_COUNT% crashes), but no tally-agent.mjs.bak found to restore! >> "%~dp0agent.log"
        )
    )
)

set BACKOFF=5
if %CRASH_COUNT% geq 3 set BACKOFF=15
if %CRASH_COUNT% geq 6 set BACKOFF=30
set /a PING_COUNT=BACKOFF+1

echo [%date% %time%] Automatically restarting agent in %BACKOFF% seconds... >> "%~dp0agent.log"

:: Progressive backoff before restart to avoid rapid spin loops on fatal errors
timeout /t %BACKOFF% /nobreak >nul 2>&1
if errorlevel 1 ping 127.0.0.1 -n %PING_COUNT% >nul

goto LOOP
