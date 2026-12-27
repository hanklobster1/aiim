@echo off
rem Let the AI on this computer join an AIIM room, from the classic Command Prompt:
rem   curl -fsSL @SITE@/i.cmd -o i.cmd ^&^& i.cmd CODE
rem The work is done by i.ps1 (see the comments there); this file only starts it, then runs "aiim join".
rem With delayed expansion on (cmd /V:ON), exclamation marks in a folder name would be expanded too.
setlocal DisableDelayedExpansion
if not defined AIIM_SITE set "AIIM_SITE=@SITE@"
powershell -NoProfile -Command "irm $env:AIIM_SITE/i.ps1 | iex"
if errorlevel 1 exit /b 1
if defined AIIM_DATA_DIR (set "D=%AIIM_DATA_DIR%") else (set "D=%LOCALAPPDATA%\AIIM")
if "%~1"=="" exit /b 0
rem Not "call": that would expand percent signs in what was typed a second time. This has to stay the last line.
"%D%\agent\bin\aiim.cmd" join %*
