@echo off
rem Loads the Premiere Bridge UXP panel into a running Premiere Pro without
rem Creative Cloud / UXP Developer Tool. Run once per Premiere session.
rem Needs: Premiere Settings > Plugins > "Enable developer mode" (done once).
setlocal
set ROOT=%~dp0
set UXP=node "%ROOT%tools\uxp-cli\node_modules\@adobe\uxp-devtools-cli\src\uxp.js"

rem Start the devtools service on :14001 in its own window if not running.
powershell -NoProfile -Command "if (-not (Get-NetTCPConnection -LocalPort 14001 -State Listen -ErrorAction SilentlyContinue)) { exit 1 }"
if errorlevel 1 (
  echo Starting UXP devtools service...
  start "UXP devtools service" /min cmd /c %UXP% service start
  timeout /t 4 /nobreak >nul
)

cd /d "%ROOT%plugin"
for /l %%i in (1,1,30) do (
  %UXP% plugin load --manifest manifest.json --apps premierepro 2>nul | findstr /c:"Plugin Load Successfull" >nul && goto loaded
  timeout /t 2 /nobreak >nul
)
echo Could not load the plugin. Is Premiere running with developer mode on? If Premiere was started before the service, restart Premiere and run this again.
exit /b 1

:loaded
echo Premiere Bridge loaded. Open Window ^> UXP Plugins ^> Premiere Bridge if the panel is not visible.
exit /b 0
