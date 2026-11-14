@echo off
setlocal
if not defined TEMP (
    echo ERROR: TEMP is not defined.
    exit /b 1
)
set "COMFY_TEST_ROOT=%TEMP%\comfyui-test-latest"
set "COMFY_TEST_DIR=%COMFY_TEST_ROOT%\comfyui"
set "UV_CACHE_DIR=%COMFY_TEST_ROOT%\cache"
set "PYTHONUTF8=1"
rem Keep dependencies out of an unrelated active Python environment.
set "VIRTUAL_ENV="
set "CONDA_PREFIX="
if not exist "%COMFY_TEST_ROOT%" mkdir "%COMFY_TEST_ROOT%"
if errorlevel 1 exit /b %errorlevel%
pushd "%COMFY_TEST_ROOT%"
if errorlevel 1 exit /b %errorlevel%

echo Updating ComfyUI in "%COMFY_TEST_DIR%"...
uvx --python 3.12 --from comfy-cli@latest comfy --skip-prompt --where local --workspace "%COMFY_TEST_DIR%" update comfy --version latest
if not errorlevel 1 goto launch

echo Preparing CPU ComfyUI in "%COMFY_TEST_DIR%"...
uvx --python 3.12 --from comfy-cli@latest comfy --skip-prompt --where local --workspace "%COMFY_TEST_DIR%" install --restore --version latest --cpu --skip-manager --fast-deps
set "COMFY_TEST_EXIT=%errorlevel%"
if not "%COMFY_TEST_EXIT%"=="0" goto done

:launch
echo ComfyUI test server: http://127.0.0.1:58189/ ^(stops automatically after one hour^)
powershell -NoProfile -Command "$ErrorActionPreference = 'Stop'; $launchArgs = '--python 3.12 --from comfy-cli@latest comfy --skip-prompt --where local --workspace ' + [char]34 + $env:COMFY_TEST_DIR + [char]34 + ' launch -- --cpu --listen 127.0.0.1 --port 58189 --disable-auto-launch --disable-partner-nodes'; $server = Start-Process uvx -ArgumentList $launchArgs -NoNewWindow -PassThru; $null = $server.Handle; if ($server.WaitForExit(3600000)) { exit $server.ExitCode }; Write-Host 'One-hour test limit reached. Stopping the test server...'; taskkill /PID $server.Id /T /F; exit $LASTEXITCODE"
set "COMFY_TEST_EXIT=%errorlevel%"
:done
popd
exit /b %COMFY_TEST_EXIT%
