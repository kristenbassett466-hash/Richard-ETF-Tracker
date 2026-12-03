@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动国家队宽基 ETF 资金监控看板...
python server.py --port 8765 --open
pause
