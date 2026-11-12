@echo off
setlocal
if not defined TEMP (
    echo ERROR: TEMP is not defined.
    exit /b 1
)
set "COMFY_TEST_ROOT=%TEMP%\comfyui-test-setup"
set "COMFY_TEST_DIR=%TEMP%\comfyui-test"
rem Keep dependencies out of an unrelated active Python environment.
set "VIRTUAL_ENV="
set "CONDA_PREFIX="
if not exist "%COMFY_TEST_ROOT%" mkdir "%COMFY_TEST_ROOT%"
if errorlevel 1 exit /b %errorlevel%
rem Comfy CLI also writes dependency compilation files to its working directory.
pushd "%COMFY_TEST_ROOT%"
if errorlevel 1 exit /b %errorlevel%

if exist "%COMFY_TEST_DIR%\.mcp-cpu-ready" if exist "%COMFY_TEST_DIR%\.venv\Scripts\python.exe" goto launch

echo Preparing CPU ComfyUI in "%COMFY_TEST_DIR%"...
uvx --python 3.12 --from comfy-cli comfy --skip-prompt --workspace "%COMFY_TEST_DIR%" install --restore --version 0.45.0 --cpu --skip-manager --fast-deps
set "COMFY_TEST_EXIT=%errorlevel%"
if not "%COMFY_TEST_EXIT%"=="0" goto done
if not exist "%COMFY_TEST_DIR%\.venv\Scripts\python.exe" (
    echo ERROR: ComfyUI environment was not created.
    popd
    exit /b 1
)
type nul > "%COMFY_TEST_DIR%\.mcp-cpu-ready"
set "COMFY_TEST_EXIT=%errorlevel%"
if not "%COMFY_TEST_EXIT%"=="0" goto done

:launch
echo ComfyUI test server: http://127.0.0.1:8189/
uvx --python 3.12 --from comfy-cli comfy --skip-prompt --workspace "%COMFY_TEST_DIR%" launch -- --cpu --listen 127.0.0.1 --port 8189 --disable-auto-launch --disable-partner-nodes
set "COMFY_TEST_EXIT=%errorlevel%"
:done
popd
exit /b %COMFY_TEST_EXIT%
