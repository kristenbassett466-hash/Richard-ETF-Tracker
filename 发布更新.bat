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
echo [2/3] 正在与远端同步并提交静态快照到 Git 仓库...
git add web/data/snapshot.js web/data/snapshot.json data/snapshot.json data/shares_cache.sqlite
git commit -m "chore: update ETF snapshot" 2>nul
git pull --rebase origin main
echo [3/3] 正在推送到远端仓库（推送后约 1 分钟公网看板自动生效）...
git push origin main
echo [完成] 已触发公网站点更新！
pause
