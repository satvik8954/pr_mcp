@echo off
rem One-time setup after cloning: installs the MCP server and the UXP devtools CLI.
setlocal
set ROOT=%~dp0

cd /d "%ROOT%server" || exit /b 1
call npm install --no-audit --no-fund || exit /b 1

cd /d "%ROOT%tools\uxp-cli" || exit /b 1
rem --ignore-scripts skips the CLI's postinstall, which fetches an inspector app we don't need.
call npm install --ignore-scripts --no-audit --no-fund || exit /b 1
rem That also skips the helper's own install step, so unpack its native Vulcan addon by hand.
set HELPER=node_modules\@adobe\uxp-devtools-helper
if not exist "%HELPER%\build" mkdir "%HELPER%\build"
tar xzf "%HELPER%\scripts\native-libs\DevtoolsHelper-v1.0.0-node-win32.tar.gz" -C "%HELPER%\build" || exit /b 1

echo.
echo Setup done. Next: enable developer mode in Premiere (Edit ^> Preferences ^> Plugins), restart Premiere, run load-plugin.cmd.
