# 国家队宽基 ETF 资金监控看板（投研升级版）

面向二级市场股票投资人的宽基 ETF 资金异动与“国家队上班迹象”实时监控看板。完整复刻原版极简设计并升级了**宽基风格透视（托大盘 vs 救小盘）**、**盘中分时放量曲线 & 尾盘 14:30–15:00 异动雷达**、**上交所/深交所官方历史份额直连**以及**基线日期对齐自检**。

## 快速启动

1. **双击** `启动看板.bat`（自动启动本地服务并在浏览器打开 `http://127.0.0.1:8765`）；
2. 或在命令行运行：
   ```powershell
   cd "d:\Richard's Antigravity\national_team_etf"
   python server.py --port 8765 --open
   ```
3. 手动仅更新历史基线与官方份额：
   ```powershell
   python update_data.py
   ```
   > 首次运行会并发拉取近 1 年上交所/深交所官方每日 ETF 份额并缓存至 `data/shares_cache.sqlite`（约 15–25 秒）；之后每日增量更新仅需约 3–5 秒，也可在网页右上角直接点**「同步基线与份额」**一键完成。

## 配置每日自动更新（可选，Windows 计划任务）

若希望每个交易日收盘及交易所披露官方份额后自动更新，可在 PowerShell 中运行一次以下命令注册定时任务（每日 15:15 刷新收盘数据，每日 20:10 同步当日交易所官方份额）：

```powershell
schtasks /create /tn "NationalTeamETF_Close" /tr "python \"d:\Richard's Antigravity\national_team_etf\update_data.py\"" /sc weekly /d MON,TUE,WED,THU,FRI /st 15:15 /f
schtasks /create /tn "NationalTeamETF_Shares" /tr "python \"d:\Richard's Antigravity\national_team_etf\update_data.py\"" /sc weekly /d MON,TUE,WED,THU,FRI /st 20:10 /f
```

## 数据源说明

- **盘中实时行情**：腾讯公开行情（`qt.gtimg.cn`），交易时段每 20 秒自动刷新；
- **精确日度成交额与收盘价**：腾讯新版日 K（`proxy.finance.qq.com`）；
- **48 段 5 分钟分时成交分布 & 尾盘集中度**：新浪 5 分钟 K 线（`quotes.sina.cn`）；
- **权威历史日度 ETF 份额**：上交所官网（`query.sse.com.cn`）+ 深交所官网（`szse.cn`）官方日度清算份额。
