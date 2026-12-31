@echo off
cd /d C:\csu_dk_cli
set "PYTHONPATH=C:\csu_dk_cli"
echo === CSU Auto Check-in: Login / Status Check ===
"C:\csu_dk_cli\.venv\Scripts\python.exe" -m csu_dk_cli --status
echo.
pause
