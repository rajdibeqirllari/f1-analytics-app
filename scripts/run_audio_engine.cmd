@echo off
rem Isolated engine for the engine-audio work (3D Broadcast engine sound): port 8005, serves frontend\dist-audio (or %1, e.g. dist-audio-before).
rem Separate from 8000 (production). Build with: npx vite build --outDir dist-audio --emptyOutDir
set D=%1
if "%D%"=="" set D=dist-audio
set RACEHYPE_DIST=C:\f1hud_app\frontend\%D%
cd /d C:\f1hud_app
C:\f1hud_app\.venv\Scripts\python.exe -m uvicorn api.main:app --host 127.0.0.1 --port 8005
