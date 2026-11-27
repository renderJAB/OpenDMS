@echo off
setlocal
cd /d "%~dp0\.."

echo ============================================================
echo  OpenDMS Self-Contained GVHMR Setup (Installs into .\models\GVHMR)
echo ============================================================
echo.

if not exist "models" mkdir models

if not exist "models\GVHMR\tools\demo\demo.py" (
    echo [1/3] Cloning GVHMR into %CD%\models\GVHMR ...
    git clone https://github.com/zju3dv/GVHMR.git models\GVHMR
    if errorlevel 1 (
        echo ERROR: git clone failed. Make sure git is installed and you have internet access.
        pause
        exit /b 1
    )
) else (
    echo [1/3] GVHMR repository already present at %CD%\models\GVHMR
)

if not exist "models\GVHMR\.venv\Scripts\python.exe" (
    echo [2/3] Creating local Python venv inside %CD%\models\GVHMR\.venv ...
    python -m venv models\GVHMR\.venv
)

echo [3/3] Installing sidecar dependencies (fastapi, uvicorn, scipy, numpy)...
models\GVHMR\.venv\Scripts\pip.exe install --upgrade pip
models\GVHMR\.venv\Scripts\pip.exe install fastapi uvicorn python-multipart scipy numpy

echo.
echo ============================================================
echo  GVHMR folder ready at: %CD%\models\GVHMR
echo  Next:
echo    1. Follow models\GVHMR\docs\INSTALL.md to install PyTorch + GVHMR weights
echo       into %CD%\models\GVHMR\.venv and %CD%\models\GVHMR\inputs\checkpoints
echo    2. Run: models\GVHMR\.venv\Scripts\python.exe scripts\gvhmr_sidecar.py
echo ============================================================
pause
