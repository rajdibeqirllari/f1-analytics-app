@echo off
rem Isolated engine for the 3D Broadcast motion work: port 8003, serves frontend\dist-motion (or %1, e.g. dist-motion-before).
rem Separate from 8002 (venue captures) and 8000 (production). Build with: npx vite build --outDir dist-motion --emptyOutDir
set D=%1
if "%D%"=="" set D=dist-motion
set RACEHYPE_DIST=C:\f1hud_app\frontend\%D%
cd /d C:\f1hud_app
C:\f1hud_app\.venv\Scripts\python.exe -m uvicorn api.main:app --host 127.0.0.1 --port 8003
