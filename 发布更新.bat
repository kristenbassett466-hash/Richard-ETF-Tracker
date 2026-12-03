@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [1/3] 正在用本机网络同步最新行情与沪深交易所官方 ETF 份额...
python update_data.py
if errorlevel 1 (
    echo [错误] 数据同步失败，请检查网络。
    pause
    exit /b 1
)
echo [2/3] 正在提交静态快照到 Git 仓库...
git add web/data/snapshot.js web/data/snapshot.json data/snapshot.json
git commit -m "chore: update ETF snapshot" 2>nul
echo [3/3] 正在推送到远端仓库（推送后 30 秒公网看板自动生效）...
git push
echo [完成] 已触发公网站点更新！
pause
