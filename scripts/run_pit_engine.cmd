@echo off
rem Isolated engine for the pit-lane work (3D Broadcast pit visits): port 8004, serves frontend\dist-pit (or %1, e.g. dist-pit-before).
rem Separate from 8000 (production), 8002 (venue captures) and 8003 (motion). Build with: npx vite build --outDir dist-pit --emptyOutDir
set D=%1
if "%D%"=="" set D=dist-pit
set RACEHYPE_DIST=C:\f1hud_app\frontend\%D%
cd /d C:\f1hud_app
C:\f1hud_app\.venv\Scripts\python.exe -m uvicorn api.main:app --host 127.0.0.1 --port 8004
