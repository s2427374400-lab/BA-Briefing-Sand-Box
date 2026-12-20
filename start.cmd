@echo off
rem Start the merged sandbox + room sync server (build if needed) and open the browser.
setlocal
set "ROOT=%~dp0"
set "NODE_DIR=D:\Deepseek harness\Deepseek harness\Data\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin"
set "PNPM=D:\Deepseek harness\Deepseek harness\Data\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
set "PATH=%NODE_DIR%;%ROOT%node_modules\.bin;%PATH%"
cd /d "%ROOT%"

if not exist "dist\index.html" (
  echo Building...
  "%NODE_DIR%\node.exe" "%PNPM%" build
  if errorlevel 1 (
    echo Build failed.
    pause
    exit /b 1
  )
)

if not exist "server\node_modules" (
  echo Installing room sync server dependencies...
  pushd server
  "%NODE_DIR%\node.exe" "%PNPM%" install --reporter=silent
  popd
)

rem Room sync server (rooms / lobby / shared replays) on 127.0.0.1:1234, proxied at /ws by vite preview.
start "ba-sandbox sync" /min "%NODE_DIR%\node.exe" "%ROOT%server\server.mjs"

rem Show LAN url so others can join (same network).
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /i "IPv4"') do echo LAN: http://%%a:4173/

start "" /min cmd /c "timeout /t 3 >nul & start "" http://127.0.0.1:4173/"
echo Serving http://127.0.0.1:4173/   (LAN url above; Ctrl+C to stop)
"%NODE_DIR%\node.exe" "%ROOT%node_modules\vite\bin\vite.js" preview --port 4173 --strictPort
