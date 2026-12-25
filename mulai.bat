@echo off
title lingkaclips.ai Server
cd /d "%~dp0"
echo ============================================
echo    lingkaclips.ai - Local Web Server
echo ============================================
echo.
where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js belum terdeteksi!
    echo Install dulu: winget install --id OpenJS.NodeJS.LTS -e
    pause
    exit /b 1
)
set "VID2CONTEXT_DIR=%~dp0..\vid2context"
if not exist "%VID2CONTEXT_DIR%\" (
    where git >nul 2>nul
    if errorlevel 1 (
        echo [WARN] Git tidak terdeteksi; vid2context tidak dapat di-clone.
        goto :startLingka
    )
    git clone https://github.com/nirholas/vid2context.git "%VID2CONTEXT_DIR%"
    if errorlevel 1 (
        echo [WARN] Clone vid2context gagal; LingkaClips tetap akan dijalankan.
        goto :startLingka
    )
)
if not exist "%VID2CONTEXT_DIR%\package.json" (
    echo [WARN] Folder vid2context tidak berisi package.json; LingkaClips tetap akan dijalankan.
    goto :startLingka
)
if not exist "%VID2CONTEXT_DIR%\node_modules\.bin\tsx.cmd" (
    pushd "%VID2CONTEXT_DIR%"
    if errorlevel 1 (
        echo [WARN] Folder vid2context tidak dapat dibuka; LingkaClips tetap akan dijalankan.
        goto :startLingka
    )
    call npm install
    if errorlevel 1 (
        popd
        echo [WARN] npm install vid2context gagal; LingkaClips tetap akan dijalankan.
        goto :startLingka
    )
    popd
)
netstat -ano -p tcp | findstr /R /C:":8790 .*LISTENING" >nul
if not errorlevel 1 (
    where curl.exe >nul 2>nul
    if errorlevel 1 (
        echo [WARN] Port 8790 sudah dipakai; vid2context tidak dijalankan ulang.
    ) else (
        curl.exe --fail --silent --max-time 2 http://127.0.0.1:8790/api/v1/healthz >nul 2>nul
        if errorlevel 1 (
            echo [WARN] Port 8790 dipakai layanan lain; vid2context tidak dijalankan.
        ) else (
            echo [INFO] vid2context sudah berjalan di port 8790.
        )
    )
    goto :startLingka
)
setlocal
set "VID2CONTEXT_ALLOW_PAID=0"
set "GEMINI_API_KEY="
pushd "%VID2CONTEXT_DIR%"
if errorlevel 1 (
    endlocal
    echo [WARN] Folder vid2context tidak dapat dibuka; LingkaClips tetap akan dijalankan.
    goto :startLingka
)
start "" /b cmd /d /c "npm run cli -- serve --port 8790 >> ""%VID2CONTEXT_DIR%\vid2context.log"" 2>&1"
popd
endlocal
where curl.exe >nul 2>nul
if errorlevel 1 (
    echo [WARN] Tidak dapat memeriksa kesiapan vid2context; cek vid2context.log.
) else (
    rem First startup can take longer while Node resolves and initializes packages.
    for /L %%I in (1,1,30) do (
        curl.exe --fail --silent --max-time 1 http://127.0.0.1:8790/api/v1/healthz >nul 2>nul
        if not errorlevel 1 goto :vid2contextReady
        timeout /t 1 /nobreak >nul
    )
    echo [WARN] vid2context belum merespons setelah 60 detik; cek vid2context.log. LingkaClips tetap akan dijalankan.
)
goto :startLingka
:vid2contextReady
echo [INFO] vid2context siap di port 8790.
:startLingka
node server.js
echo.
echo [INFO] Server berhenti.
pause
