@echo off
rem Meetingly Local: download, set up and start, end to end (Windows 10/11).
rem
rem   Download install.bat and double-click it, or in a terminal:
rem   curl -fsSLo install.bat https://raw.githubusercontent.com/SutirthaBoss/meetingly-ai/main/install.bat && install.bat
rem
rem Run it again any time to update and start. It:
rem   1. checks Git and Node.js 22+ (offers to install them with winget),
rem   2. downloads or updates the code in %USERPROFILE%\meetingly-ai,
rem   3. installs the app, Electron and the on-device speech engine,
rem   4. installs Ollama if needed (asks first), starts it and downloads a model that fits this computer,
rem   5. points Meetingly Local at that model (no account, nothing leaves the computer),
rem   6. starts the app.
rem
rem Options (environment variables, e.g. "set MEETINGLY_NO_START=1" before running):
rem   MEETINGLY_DIR      where the code goes (default %USERPROFILE%\meetingly-ai)
rem   MEETINGLY_MODEL    Ollama model (default: gpt-oss:20b with 24 GB+ memory, else qwen3:4b-instruct)
rem   MEETINGLY_LISTEN=1 start listening as soon as the app opens
rem   MEETINGLY_NO_START=1  set up only, don't start
rem   MEETINGLY_YES=1    answer yes to every question (unattended installs)
rem   MEETINGLY_REPO     another copy of the code
setlocal EnableExtensions
title Meetingly Local setup

if "%MEETINGLY_REPO%"=="" (set "REPO=https://github.com/SutirthaBoss/meetingly-ai.git") else (set "REPO=%MEETINGLY_REPO%")
if "%MEETINGLY_DIR%"=="" (set "DIR=%USERPROFILE%\meetingly-ai") else (set "DIR=%MEETINGLY_DIR%")

echo.
echo ==^> Checking the tools
where git >nul 2>nul || call :install_tool Git.Git git "Git"
where git >nul 2>nul || call :fail "Git is missing: https://git-scm.com/download/win"
if errorlevel 1 exit /b 1
call :node_ok || call :install_tool OpenJS.NodeJS.LTS node "Node.js LTS"
call :node_ok || call :fail "Node.js 22 or newer is needed: https://nodejs.org/en/download"
if errorlevel 1 exit /b 1
for /f "delims=" %%v in ('node -v') do echo     node %%v

echo.
echo ==^> Getting the code into %DIR%
if exist "%DIR%\.git" (
  git -C "%DIR%" pull --ff-only || (call :fail "could not update %DIR% - commit or stash local changes, then run this again" & exit /b 1)
) else (
  git clone --depth 1 "%REPO%" "%DIR%" || (call :fail "could not download the code" & exit /b 1)
)
cd /d "%DIR%\app" || (call :fail "%DIR%\app is missing" & exit /b 1)

echo.
echo ==^> Installing the app (a few minutes the first time)
call npm ci --no-audit --no-fund --loglevel=error || (call :fail "npm ci failed" & exit /b 1)
rem Electron's own download step (npm no longer runs it on install).
node node_modules\electron\install.js || (call :fail "Electron download failed" & exit /b 1)
echo.
echo ==^> Downloading the on-device speech engine
call npm run --silent fetch:asr -- --this-platform || (call :fail "speech engine download failed" & exit /b 1)

echo.
echo ==^> Setting up Ollama (the local AI model)
where ollama >nul 2>nul || call :install_tool Ollama.Ollama ollama "Ollama"
where ollama >nul 2>nul || if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" set "PATH=%PATH%;%LOCALAPPDATA%\Programs\Ollama"
where ollama >nul 2>nul || (call :fail "Ollama is needed: https://ollama.com/download" & exit /b 1)
node scripts\configure-local.mjs --wait-ollama 3
if errorlevel 1 (
  echo     Starting Ollama...
  start "Ollama" /min ollama serve
  node scripts\configure-local.mjs --wait-ollama 90 || (call :fail "Ollama did not start. Start it from the Start menu, then run this again." & exit /b 1)
)
if "%MEETINGLY_MODEL%"=="" (
  for /f "delims=" %%m in ('node scripts\configure-local.mjs --pick-model') do set "MODEL=%%m"
) else (
  set "MODEL=%MEETINGLY_MODEL%"
)
echo     Model: %MODEL% (downloaded once; gpt-oss:20b is about 13 GB)
ollama pull %MODEL% || (call :fail "could not download %MODEL%" & exit /b 1)
node scripts\configure-local.mjs --check-model %MODEL% || (call :fail "%MODEL% did not answer" & exit /b 1)
node scripts\configure-local.mjs --model %MODEL% || (call :fail "could not write the settings" & exit /b 1)

echo.
echo ==^> Ready
echo     Code:        %DIR%
echo     Start later: cd /d "%DIR%\app" ^&^& npm run dev    (or run this script again to update and start)
echo     In the app:  Ctrl+L starts listening. Tray icon -^> "Show answers on phone (QR)..." pairs your phone.
echo     Windows may ask to allow network access for the phone view: allow it on private networks.

if "%MEETINGLY_NO_START%"=="1" (
  echo     MEETINGLY_NO_START=1: not starting the app.
  exit /b 0
)
echo.
echo ==^> Starting Meetingly Local (close this window or press Ctrl+C to quit it)
if "%MEETINGLY_LISTEN%"=="1" set "MEETINGLY_AUTOSTART=listen"
call npm run dev
exit /b %errorlevel%

rem ---------------------------------------------------------------------------------------------------------------
:node_ok
where node >nul 2>nul || exit /b 1
node -e "process.exit(+process.versions.node.split('.')[0] >= 22 ? 0 : 1)"
exit /b %errorlevel%

rem :install_tool <winget id> <command> <label> - installs with winget after asking, then reloads PATH.
:install_tool
where winget >nul 2>nul || (echo     %~3 is missing and winget is not available. & exit /b 1)
if not "%MEETINGLY_YES%"=="1" (
  choice /C YN /N /M "    %~3 is missing. Install it with winget? [Y/N] "
  if errorlevel 2 exit /b 1
)
winget install -e --id %~1 --silent --accept-source-agreements --accept-package-agreements
call :reload_path
exit /b 0

rem Picks up PATH changes made by installers in this same window.
:reload_path
for /f "usebackq delims=" %%p in (`powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"`) do set "PATH=%%p"
exit /b 0

:fail
echo.
echo Setup stopped: %~1
if not "%MEETINGLY_YES%"=="1" pause
exit /b 1
