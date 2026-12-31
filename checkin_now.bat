@echo off
cd /d C:\csu_dk_cli
set "PYTHONPATH=C:\csu_dk_cli"
echo === CSU Auto Check-in: Run Now ===
"C:\csu_dk_cli\.venv\Scripts\python.exe" C:\csu_dk_cli\auto_checkin.py --no-delay
echo.
pause
