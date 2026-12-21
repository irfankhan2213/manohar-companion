@echo off
title Manohar Companion - Tally Sync
cd /d "%~dp0"

:SYNC_RUN
call run-agent.bat sync %*
if %errorlevel% equ 42 (
    echo.
    echo =====================================================================
    echo  [OTA UPDATE] Agent bundle was updated! Running sync with new version...
    echo =====================================================================
    timeout /t 2 /nobreak >nul 2>&1
    goto SYNC_RUN
)
pause
