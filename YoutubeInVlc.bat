@echo off
setlocal
title YouTube in VLC

set "PROXY_SCRIPT="
if exist "%~dp0ytvlc_proxy.js" set "PROXY_SCRIPT=%~dp0ytvlc_proxy.js"
if not defined PROXY_SCRIPT if exist "%ProgramFiles%\VideoLAN\VLC\ytvlc_proxy.js" set "PROXY_SCRIPT=%ProgramFiles%\VideoLAN\VLC\ytvlc_proxy.js"
if not defined PROXY_SCRIPT if exist "%ProgramFiles(x86)%\VideoLAN\VLC\ytvlc_proxy.js" set "PROXY_SCRIPT=%ProgramFiles(x86)%\VideoLAN\VLC\ytvlc_proxy.js"

if not defined PROXY_SCRIPT (
    echo [ERROR] ytvlc_proxy.js was not found.
    echo Place it next to this .bat file or in "%ProgramFiles%\VideoLAN\VLC\".
    pause
    exit /b 1
)

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js was not found in PATH.
    pause
    exit /b 1
)

:prompt
echo.
set "YT_URL="
set /p "YT_URL=Paste YouTube link: "

if not defined YT_URL exit /b 0
set "YT_URL=%YT_URL:"=%"

echo.
node "%PROXY_SCRIPT%" "%YT_URL%"
if errorlevel 1 (
    echo.
    pause
)
goto prompt
