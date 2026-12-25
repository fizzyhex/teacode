@echo off
rem Mistral Nano (NemoChonk Nano CHiPS-Abliterated, Compact) on Strata 0.2.42, engine 0.1.94: http://127.0.0.1:18455/v1
rem Runs in the foreground; start-strata-nano-bg.ps1 starts it detached with its RAM guard. A config named after this
rem file is used instead of strata-nano.json, for a trial run. Everything it writes stays below C:\strata-nano.
setlocal
set "HERE=C:\strata-nano"
set "CONFIG=%HERE%\strata-nano.json"
if not "%~1"=="" set "CONFIG=%~1"
set "NO_COLOR=1"
set "PYTHONUTF8=1"
set "PYTHONNOUSERSITE=1"
set "PYTHONDONTWRITEBYTECODE=1"
set "TEMP=%HERE%\tmp"
set "TMP=%HERE%\tmp"
set "HF_HOME=%HERE%\hf"
set "STRATA_HOME=%HERE%\state"
set "STRATA_DATA_DIR=%HERE%\state"
set "STRATA_STATE_DIR=%HERE%\state"
set "STRATA_RUNTIME_DIR=%HERE%\state\runtime"
set "STRATA_PROFILE_DIR=%HERE%\state\profiles"
set "LOCALAPPDATA=%HERE%\state\local"
set "LOG=%HERE%\logs\server"
for %%d in (tmp hf state logs) do if not exist "%HERE%\%%d" mkdir "%HERE%\%%d"
if exist "%HERE%\logs\engine.log" move /y "%HERE%\logs\engine.log" "%HERE%\logs\engine.previous.log" >nul
if exist %LOG%.log move /y %LOG%.log %LOG%.previous.log >nul
echo ==== start %date% %time% %CONFIG% > %LOG%.log
cd /d "%HERE%\control"
"%HERE%\control\python\python.exe" -u "%HERE%\control\serve\server.py" --engine strata --config "%CONFIG%" ^
  --host 127.0.0.1 --port 18455 --offline >> %LOG%.log 2>&1
echo ==== exit %errorlevel% %date% %time% >> %LOG%.log
