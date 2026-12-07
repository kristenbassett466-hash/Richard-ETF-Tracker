"""国家队宽基 ETF 监控看板 —— 数据采集与历史基线构建引擎。

数据源（全部免费公开、零账号依赖）：
1. 腾讯实时行情 (qt.gtimg.cn)：24 只 ETF 盘中实时价、成交额、内外盘、换手率、最新份额
2. 腾讯新版日 K (proxy.finance.qq.com)：近 1 年精确日成交额与收盘价（20日均额与近30日走势）
3. 新浪 5 分钟 K 线 (quotes.sina.cn)：近 20 日 48 段盘中分时成交分布曲线 + 尾盘 14:30-15:00 占比
4. 上交所官网 (query.sse.com.cn) & 深交所官网 (szse.cn)：近 1 年每日权威官方清算 ETF 份额（带本地 SQLite 缓存）
"""

from __future__ import annotations

import concurrent.futures
import datetime as dt
import io
import json
import re
import sqlite3
import sys
import time
import warnings
from pathlib import Path
from typing import Any

import pandas as pd
import requests

from config import (
    DATA_DIR,
    DB_PATH,
    ETF_UNIVERSE,
    HISTORY_TRADING_DAYS,
    INTRADAY_SLOTS,
    SNAPSHOT_PATH,
    STATIC_SNAPSHOT_JS,
    STATIC_SNAPSHOT_JSON,
    STYLE_GROUPS,
)
from policy_tracker import build_policy_payload

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"
)

TAIL_SLOTS = {"14:35", "14:40", "14:45", "14:50", "14:55", "15:00"}


def _session() -> requests.Session:
    s = requests.Session()
    s.headers.update({"User-Agent": UA})
    return s


def init_db() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS etf_shares (
            trade_date TEXT NOT NULL,
            code TEXT NOT NULL,
            shares REAL NOT NULL,
            source TEXT NOT NULL,
            PRIMARY KEY (trade_date, code)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS fetch_log (
            exchange TEXT NOT NULL,
            trade_date TEXT NOT NULL,
            status TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (exchange, trade_date)
        )
        """
    )
    conn.commit()
    return conn


def fetch_tencent_realtime(codes: list[dict[str, Any]] | None = None) -> dict[str, dict[str, Any]]:
    """批量拉取腾讯实时行情（单次 HTTP 请求覆盖全部 24 只 ETF）。"""
    universe = codes or ETF_UNIVERSE
    tcodes = [f"{e['exchange']}{e['code']}" for e in universe]
    url = f"https://qt.gtimg.cn/q={','.join(tcodes)}"
    r = requests.get(url, headers={"User-Agent": UA}, timeout=10)
    r.raise_for_status()
    result: dict[str, dict[str, Any]] = {}
    for line in r.text.strip().splitlines():
        if '="' not in line:
            continue
        m = re.match(r'^v_([a-z]{2}\d{6})="(.*)";?$', line.strip())
        if not m:
            continue
        tcode, body = m.group(1), m.group(2)
        parts = body.split("~")
        if len(parts) < 46:
            continue
        code = parts[2]
        price = _f(parts[3])
        prev_close = _f(parts[4])
        open_px = _f(parts[5])
        vol_hands = _f(parts[6])
        outer_lots = _f(parts[7])
        inner_lots = _f(parts[8])
        ts_raw = parts[30] if len(parts) > 30 else ""
        chg = _f(parts[31]) if len(parts) > 31 else 0.0
        pct = _f(parts[32]) if len(parts) > 32 else 0.0
        amount_wan = _f(parts[37]) if len(parts) > 37 else 0.0
        turnover = _f(parts[38]) if len(parts) > 38 else 0.0
        mktcap_yi = _f(parts[44]) if len(parts) > 44 and parts[44] else (_f(parts[45]) if len(parts) > 45 else 0.0)
        shares = _f(parts[72]) if len(parts) > 72 and parts[72] else (_f(parts[73]) if len(parts) > 73 else 0.0)
        if shares <= 0 and mktcap_yi > 0 and price > 0:
            shares = (mktcap_yi * 1e8) / price

        amount_yi = amount_wan / 10000.0
        tot_lots = outer_lots + inner_lots
        active_net_yi = ((outer_lots - inner_lots) / tot_lots * amount_yi) if tot_lots > 0 else 0.0

        ts_fmt = ""
        date_fmt = ""
        if len(ts_raw) >= 14:
            date_fmt = f"{ts_raw[0:4]}-{ts_raw[4:6]}-{ts_raw[6:8]}"
            ts_fmt = f"{date_fmt} {ts_raw[8:10]}:{ts_raw[10:12]}:{ts_raw[12:14]}"

        result[code] = {
            "code": code,
            "tcode": tcode,
            "name_rt": parts[1],
            "price": round(price, 4),
            "prev_close": round(prev_close, 4),
            "open": round(open_px, 4),
            "vol_hands": vol_hands,
            "outer_lots": outer_lots,
            "inner_lots": inner_lots,
            "chg": round(chg, 4),
            "pct": round(pct, 2),
            "amount_wan": round(amount_wan, 2),
            "amount_yi": round(amount_yi, 4),
            "active_net_yi": round(active_net_yi, 4),
            "turnover": round(turnover, 2),
            "mktcap_yi": round(mktcap_yi, 2),
            "shares": shares,
            "shares_yi": round(shares / 1e8, 2),
            "ts": ts_fmt,
            "date": date_fmt,
        }
    return result


def fetch_tencent_daily(tcode: str, limit: int = 265) -> list[dict[str, Any]]:
    """拉取腾讯新版日 K（含精确每日成交额）。"""
    urls = [
        f"https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param={tcode},day,,,{limit},qfq",
        f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={tcode},day,,,{limit},qfq",
    ]
    for url in urls:
        try:
            r = requests.get(url, headers={"User-Agent": UA}, timeout=12)
            r.raise_for_status()
            payload = r.json()
            node = payload.get("data", {}).get(tcode, {})
            rows = node.get("qfqday") or node.get("day") or []
            if not rows:
                continue
            out: list[dict[str, Any]] = []
            prev_c = None
            for row in rows:
                date_str = str(row[0])[:10]
                op, cl, hi, lo = _f(row[1]), _f(row[2]), _f(row[3]), _f(row[4])
                vol_hands = _f(row[5])
                if len(row) >= 9 and row[8] not in (None, ""):
                    amt_yi = _f(row[8]) / 10000.0
                else:
                    avg_p = (op + cl + hi + lo) / 4.0 if (op and cl and hi and lo) else cl
                    amt_yi = vol_hands * 100.0 * avg_p / 1e8
                pct = ((cl - prev_c) / prev_c * 100.0) if (prev_c and prev_c > 0) else 0.0
                prev_c = cl
                out.append(
                    {
                        "date": date_str,
                        "open": round(op, 4),
                        "close": round(cl, 4),
                        "high": round(hi, 4),
                        "low": round(lo, 4),
                        "amount_yi": round(amt_yi, 4),
                        "pct": round(pct, 2),
                    }
                )
            return out
        except Exception:
            continue
    return []


def fetch_sina_5m(tcode: str, datalen: int = 1020) -> dict[str, dict[str, float]]:
    """拉取新浪 5 分钟 K 线，返回 {date: {HH:MM: amount_yi}}。"""
    url = (
        "https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_x=/"
        f"CN_MarketDataService.getKLineData?symbol={tcode}&scale=5&ma=no&datalen={datalen}"
    )
    try:
        r = requests.get(url, headers={"User-Agent": UA, "Referer": "https://finance.sina.com.cn/"}, timeout=12)
        r.raise_for_status()
        txt = r.text
        start = txt.find("[")
        end = txt.rfind("]")
        if start < 0 or end < 0:
            return {}
        bars = json.loads(txt[start : end + 1])
        by_day: dict[str, dict[str, float]] = {}
        for b in bars:
            day_ts = str(b.get("day", ""))
            if len(day_ts) < 16:
                continue
            d_str = day_ts[:10]
            slot = day_ts[11:16]
            amt_raw = _f(b.get("amount"))
            if amt_raw <= 0:
                vol = _f(b.get("volume"))
                cl = _f(b.get("close"))
                amt_raw = vol * cl
            by_day.setdefault(d_str, {})[slot] = amt_raw / 1e8
        return by_day
    except Exception:
        return {}


def compute_intraday_profile(
    bars_by_day: dict[str, dict[str, float]],
    latest_trade_date: str,
) -> dict[str, Any]:
    """计算 48 段 20 日均分时累积占比曲线、20 日尾盘占比均值、以及最新交易日分时累积成交额曲线。"""
    hist_days = sorted(d for d in bars_by_day.keys() if d < latest_trade_date)
    complete_days = [d for d in hist_days if len(bars_by_day[d]) >= 44][-20:]

    shape_acc = [0.0] * len(INTRADAY_SLOTS)
    tail_ratios: list[float] = []
    valid_days = 0

    for d in complete_days:
        day_map = bars_by_day[d]
        total = sum(day_map.get(s, 0.0) for s in INTRADAY_SLOTS)
        if total <= 0:
            continue
        valid_days += 1
        cum = 0.0
        for idx, slot in enumerate(INTRADAY_SLOTS):
            cum += day_map.get(slot, 0.0)
            shape_acc[idx] += cum / total
        tail_amt = sum(day_map.get(s, 0.0) for s in TAIL_SLOTS)
        tail_ratios.append(tail_amt / total)

    if valid_days > 0:
        shape = [round(v / valid_days, 5) for v in shape_acc]
        shape[-1] = 1.0
        tail_base = round(sum(tail_ratios) / len(tail_ratios), 4)
    else:
        # 兜底线性曲线
        n = len(INTRADAY_SLOTS)
        shape = [round((i + 1) / n, 5) for i in range(n)]
        tail_base = 0.145

    # 最新交易日分时累积成交额（亿元）与尾盘占比
    today_map = bars_by_day.get(latest_trade_date, {})
    today_cum: list[float | None] = []
    today_tail_ratio: float | None = None
    today_tail_amt: float | None = None
    if today_map:
        last_slot = max(today_map.keys())
        cum = 0.0
        for slot in INTRADAY_SLOTS:
            if slot <= last_slot:
                cum += today_map.get(slot, 0.0)
                today_cum.append(round(cum, 4))
            else:
                today_cum.append(None)
        if last_slot >= "14:55" and cum > 0:
            t_amt = sum(today_map.get(s, 0.0) for s in TAIL_SLOTS)
            today_tail_amt = round(t_amt, 4)
            today_tail_ratio = round(t_amt / cum, 4)
    else:
        today_cum = [None] * len(INTRADAY_SLOTS)

    return {
        "shape": shape,
        "shape_days": valid_days,
        "tail_ratio_base": tail_base,
        "tail_ratio": today_tail_ratio,
        "tail_amt_yi": today_tail_amt,
        "today_cum_yi": today_cum,
    }


def _fetch_sse_day(trade_date: str, target_codes: set[str]) -> tuple[str, list[tuple[str, str, float, str]]]:
    url = (
        "https://query.sse.com.cn/commonQuery.do"
        f"?sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE={trade_date}"
    )
    headers = {"Referer": "https://www.sse.com.cn/", "User-Agent": UA}
    for attempt in range(2):
        try:
            r = requests.get(url, headers=headers, timeout=12)
            r.raise_for_status()
            rows = r.json().get("result", []) or []
            out: list[tuple[str, str, float, str]] = []
            for row in rows:
                code = str(row.get("SEC_CODE", "")).strip()
                if code in target_codes:
                    vol_wan = _f(row.get("TOT_VOL"))
                    if vol_wan > 0:
                        out.append((trade_date, code, vol_wan * 10000.0, "sse"))
            return trade_date, out
        except Exception:
            if attempt == 0:
                time.sleep(0.4)
    return trade_date, []


def _fetch_szse_range(start_date: str, end_date: str, target_codes: set[str]) -> list[tuple[str, str, float, str]]:
    """拉取深交所官方 ETF 日频份额（单次区间 <= 6 个月）。"""
    url = "http://www.szse.cn/api/report/ShowReport"
    params = {
        "SHOWTYPE": "xlsx",
        "CATALOGID": "scsj_fund_jjgm",
        "TABKEY": "tab1",
        "txtStart": start_date,
        "txtEnd": end_date,
        "jjlb": "ETF",
    }
    headers = {"Referer": "http://www.szse.cn/market/fund/volume/etf/index.html", "User-Agent": UA}
    for attempt in range(2):
        try:
            r = requests.get(url, params=params, headers=headers, timeout=30)
            r.raise_for_status()
            if len(r.content) < 500:
                return []
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                df = pd.read_excel(io.BytesIO(r.content), engine="openpyxl")
            if df.empty or "基金代码" not in df.columns:
                return []
            share_col = "基金规模(份)" if "基金规模(份)" in df.columns else "基金份额"
            if share_col not in df.columns:
                return []
            df["code"] = df["基金代码"].astype(str).str.strip().str.replace(r"\.0$", "", regex=True).str.zfill(6)
            df = df[df["code"].isin(target_codes)].copy()
            if df.empty:
                return []
            df["d"] = pd.to_datetime(df["日期"], errors="coerce").dt.strftime("%Y-%m-%d")
            df["s"] = pd.to_numeric(df[share_col].astype(str).str.replace(",", "", regex=False), errors="coerce")
            out: list[tuple[str, str, float, str]] = []
            for row in df.itertuples(index=False):
                if pd.notna(row.d) and pd.notna(row.s) and row.s > 0:
                    out.append((row.d, row.code, float(row.s), "szse"))
            return out
        except Exception as e:
            print(f"[warn] SZSE {start_date}~{end_date} attempt {attempt+1} failed: {e}")
            time.sleep(0.8)
    return []


def sync_official_shares(conn: sqlite3.Connection, trading_dates: list[str], progress_cb=None) -> None:
    """增量同步上交所与深交所近 1 年每日官方 ETF 份额到本地 SQLite。"""
    sh_codes = {e["code"] for e in ETF_UNIVERSE if e["exchange"] == "sh"}
    sz_codes = {e["code"] for e in ETF_UNIVERSE if e["exchange"] == "sz"}
    target_dates = trading_dates[-HISTORY_TRADING_DAYS:]
    if not target_dates:
        return

    now_iso = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    # 1. 检查上交所缺失日期（已存在 >= 12 只核心沪市 ETF 或近3天外已标记的跳过；最近3个交易日总是尝试补抓）
    cur = conn.execute(
        "SELECT trade_date, COUNT(*) FROM etf_shares WHERE source='sse' GROUP BY trade_date"
    )
    sse_counts = dict(cur.fetchall())
    recent_cut = set(target_dates[-3:])
    sse_missing = [d for d in target_dates if sse_counts.get(d, 0) < 12 or d in recent_cut]

    if sse_missing:
        if progress_cb:
            progress_cb(f"正在同步上交所官方 ETF 份额（待拉取 {len(sse_missing)} 个交易日）...")
        rows_to_save: list[tuple[str, str, float, str]] = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
            futs = [ex.submit(_fetch_sse_day, d, sh_codes) for d in sse_missing]
            for fut in concurrent.futures.as_completed(futs):
                d_str, recs = fut.result()
                if recs:
                    rows_to_save.extend(recs)
                    conn.execute(
                        "INSERT OR REPLACE INTO fetch_log VALUES (?, ?, ?, ?)",
                        ("sse", d_str, "ok", now_iso),
                    )
        if rows_to_save:
            conn.executemany(
                "INSERT OR REPLACE INTO etf_shares (trade_date, code, shares, source) VALUES (?, ?, ?, ?)",
                rows_to_save,
            )
            conn.commit()

    # 2. 检查深交所缺失日期，按最多 150 天分段请求
    cur = conn.execute(
        "SELECT trade_date, COUNT(*) FROM etf_shares WHERE source='szse' GROUP BY trade_date"
    )
    szse_counts = dict(cur.fetchall())
    szse_missing = [d for d in target_dates if szse_counts.get(d, 0) < 6 or d in recent_cut]

    if szse_missing:
        szse_missing.sort()
        # 拆分为若干不超过 150 自然日的区间；单日/短区间向前多扩 5 天以避开深交所单日接口偶发空包
        chunks: list[tuple[str, str]] = []
        s_dt = dt.date.fromisoformat(szse_missing[0]) - dt.timedelta(days=5)
        e_limit = dt.date.fromisoformat(szse_missing[-1])
        cur_start = s_dt
        while cur_start <= e_limit:
            cur_end = min(cur_start + dt.timedelta(days=145), e_limit)
            if any(cur_start.isoformat() <= d <= cur_end.isoformat() for d in szse_missing):
                chunks.append((cur_start.isoformat(), cur_end.isoformat()))
            cur_start = cur_end + dt.timedelta(days=1)

        if progress_cb:
            progress_cb(f"正在同步深交所官方 ETF 份额（{len(chunks)} 个日期区间）...")
        sz_rows: list[tuple[str, str, float, str]] = []
        for c_start, c_end in chunks:
            sz_rows.extend(_fetch_szse_range(c_start, c_end, sz_codes))
        if sz_rows:
            conn.executemany(
                "INSERT OR REPLACE INTO etf_shares (trade_date, code, shares, source) VALUES (?, ?, ?, ?)",
                sz_rows,
            )
            conn.commit()


def build_snapshot(progress_cb=None) -> dict[str, Any]:
    """完整构建并写入 data/snapshot.json。"""
    t0 = time.time()
    conn = init_db()

    if progress_cb:
        progress_cb("1/4 正在拉取腾讯实时行情...")
    rt_map = fetch_tencent_realtime()

    if progress_cb:
        progress_cb("2/4 正在并发拉取 24 只 ETF 近 1 年精确日 K 与近 20 日 5 分钟分时数据...")

    daily_map: dict[str, list[dict[str, Any]]] = {}
    intraday_raw_map: dict[str, dict[str, dict[str, float]]] = {}

    def _fetch_one_kline(etf: dict[str, Any]) -> tuple[str, list[dict[str, Any]], dict[str, dict[str, float]]]:
        tcode = f"{etf['exchange']}{etf['code']}"
        d_rows = fetch_tencent_daily(tcode, limit=265)
        m_rows = fetch_sina_5m(tcode, datalen=1020)
        return etf["code"], d_rows, m_rows

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        for code, d_rows, m_rows in ex.map(_fetch_one_kline, ETF_UNIVERSE):
            daily_map[code] = d_rows
            intraday_raw_map[code] = m_rows

    # 确定基准交易日序列（取 510300 日 K）
    ref_daily = daily_map.get("510300") or next((v for v in daily_map.values() if v), [])
    trading_dates = sorted({r["date"] for r in ref_daily})
    # 若实时行情日期晚于日 K 最新日期，纳入最新交易日
    rt_dates = [v["date"] for v in rt_map.values() if v.get("date")]
    latest_trade_date = max(rt_dates) if rt_dates else (trading_dates[-1] if trading_dates else dt.date.today().isoformat())
    if latest_trade_date not in trading_dates:
        trading_dates.append(latest_trade_date)
        trading_dates.sort()

    if progress_cb:
        progress_cb("3/4 正在同步上交所 / 深交所官方历史日度 ETF 份额...")
    sync_official_shares(conn, trading_dates, progress_cb=progress_cb)

    # 读取所有缓存的官方份额 {code: {date: shares}}
    shares_by_code: dict[str, dict[str, float]] = {e["code"]: {} for e in ETF_UNIVERSE}
    cur = conn.execute("SELECT trade_date, code, shares FROM etf_shares ORDER BY trade_date ASC")
    for d_str, code, sh in cur.fetchall():
        if code in shares_by_code:
            shares_by_code[code][d_str] = float(sh)

    # 构建收盘价查询表 {code: {date: close}}
    close_by_code: dict[str, dict[str, float]] = {}
    for e in ETF_UNIVERSE:
        c = e["code"]
        cmap = {r["date"]: r["close"] for r in daily_map.get(c, [])}
        if c in rt_map and rt_map[c].get("date") and rt_map[c].get("price", 0) > 0:
            cmap[rt_map[c]["date"]] = rt_map[c]["price"]
        close_by_code[c] = cmap

    # 找出官方份额共同最新日期（沪深双市场均已披露的最新日期）
    sh_dates = sorted({d for e in ETF_UNIVERSE if e["exchange"] == "sh" and e["group"] == "core" for d in shares_by_code[e["code"]]})
    sz_dates = sorted({d for e in ETF_UNIVERSE if e["exchange"] == "sz" and e["group"] == "core" for d in shares_by_code[e["code"]]})
    common_share_dates = sorted(set(sh_dates) & set(sz_dates))
    latest_official_share_date = common_share_dates[-1] if common_share_dates else ""
    prev_official_share_date = common_share_dates[-2] if len(common_share_dates) >= 2 else ""

    if progress_cb:
        progress_cb("4/4 正在计算同时点放量基线、尾盘集中度与加仓指数...")

    # 组装 24 只 ETF 项
    items: list[dict[str, Any]] = []
    core_today_cum_acc = [0.0] * len(INTRADAY_SLOTS)
    core_today_has_slot = [False] * len(INTRADAY_SLOTS)
    core_avg20_cum_acc = [0.0] * len(INTRADAY_SLOTS)

    for e in ETF_UNIVERSE:
        code = e["code"]
        tcode = f"{e['exchange']}{code}"
        rt = rt_map.get(code, {})
        d_rows = daily_map.get(code, [])

        # 20 日均额（严格取 latest_trade_date 之前的近 20 个交易日）
        prior_days = [r for r in d_rows if r["date"] < latest_trade_date]
        last20 = prior_days[-20:]
        avg20_yi = round(sum(r["amount_yi"] for r in last20) / len(last20), 4) if last20 else 0.0

        # 近 30 日成交额（含最新交易日，若日 K 尚未含今日则补入实时成交额）
        hist_rows = list(d_rows[-30:])
        if rt.get("date") == latest_trade_date:
            if hist_rows and hist_rows[-1]["date"] == latest_trade_date:
                hist_rows[-1] = {
                    **hist_rows[-1],
                    "amount_yi": round(rt.get("amount_yi", hist_rows[-1]["amount_yi"]), 4),
                    "close": rt.get("price", hist_rows[-1]["close"]),
                    "pct": rt.get("pct", hist_rows[-1]["pct"]),
                }
            else:
                hist_rows.append(
                    {
                        "date": latest_trade_date,
                        "amount_yi": round(rt.get("amount_yi", 0.0), 4),
                        "close": rt.get("price", 0.0),
                        "pct": rt.get("pct", 0.0),
                    }
                )
        hist30 = hist_rows[-30:]

        # 5 分钟分时曲线与尾盘占比
        profile = compute_intraday_profile(intraday_raw_map.get(code, {}), latest_trade_date)
        if e["group"] == "core":
            for i in range(len(INTRADAY_SLOTS)):
                core_avg20_cum_acc[i] += avg20_yi * profile["shape"][i]
                if profile["today_cum_yi"][i] is not None:
                    core_today_cum_acc[i] += profile["today_cum_yi"][i]
                    core_today_has_slot[i] = True

        # 官方日度份额与单日净申赎（严格 apples-to-apples 单日对比）
        smap = shares_by_code.get(code, {})
        code_dates = sorted(smap.keys())
        off_cur_date = latest_official_share_date if latest_official_share_date in smap else (code_dates[-1] if code_dates else "")
        off_prev_date = ""
        if off_cur_date:
            earlier = [d for d in code_dates if d < off_cur_date]
            off_prev_date = earlier[-1] if earlier else ""

        off_shares = smap.get(off_cur_date, 0.0) if off_cur_date else 0.0
        off_prev_shares = smap.get(off_prev_date, 0.0) if off_prev_date else 0.0
        off_px = close_by_code.get(code, {}).get(off_cur_date) or rt.get("price") or 0.0

        daily_share_delta_yi = round((off_shares - off_prev_shares) / 1e8, 3) if (off_shares > 0 and off_prev_shares > 0) else None
        daily_flow_est_yi = round(daily_share_delta_yi * off_px, 2) if (daily_share_delta_yi is not None and off_px > 0) else None

        # 最新份额：优先取实时行情份额（若有效），否则取官方最新份额
        rt_shares = rt.get("shares", 0.0)
        cur_shares = rt_shares if rt_shares > 0 else off_shares
        cur_price = rt.get("price") or (d_rows[-1]["close"] if d_rows else 0.0)
        mktcap_yi = rt.get("mktcap_yi") or (round(cur_shares * cur_price / 1e8, 2) if cur_shares > 0 and cur_price > 0 else 0.0)

        tail_amp = (
            round(profile["tail_ratio"] / profile["tail_ratio_base"], 2)
            if (profile["tail_ratio"] is not None and profile["tail_ratio_base"] > 0)
            else None
        )

        items.append(
            {
                "code": code,
                "tcode": tcode,
                "exchange": e["exchange"],
                "name": e["name"],
                "index": e["index"],
                "style": e["style"],
                "group": e["group"],
                "huijin_yi": e["huijin_yi"],
                "price": cur_price,
                "prev_close": rt.get("prev_close", 0.0),
                "pct": rt.get("pct", 0.0),
                "amount_yi": rt.get("amount_yi", 0.0),
                "amount_wan": rt.get("amount_wan", 0.0),
                "active_net_yi": rt.get("active_net_yi", 0.0),
                "outer_lots": rt.get("outer_lots", 0.0),
                "inner_lots": rt.get("inner_lots", 0.0),
                "turnover": rt.get("turnover", 0.0),
                "mktcap_yi": round(mktcap_yi, 2),
                "shares": cur_shares,
                "shares_yi": round(cur_shares / 1e8, 2),
                "official_share_date": off_cur_date,
                "official_prev_date": off_prev_date,
                "official_shares_yi": round(off_shares / 1e8, 2),
                "daily_share_delta_yi": daily_share_delta_yi,
                "daily_flow_est_yi": daily_flow_est_yi,
                "avg20_yi": avg20_yi,
                "tail_ratio": profile["tail_ratio"],
                "tail_ratio_base": profile["tail_ratio_base"],
                "tail_amt_yi": profile["tail_amt_yi"],
                "tail_amp": tail_amp,
                "shape": profile["shape"],
                "today_cum_yi": profile["today_cum_yi"],
                "hist30": hist30,
                "ts": rt.get("ts", ""),
                "date": rt.get("date", latest_trade_date),
            }
        )

    # 构建核心池 20 只 ETF 近 1 年官方每日份额变化 & 估算资金流向序列
    core_etfs = [e for e in ETF_UNIVERSE if e["group"] == "core"]
    hist_dates = [d for d in common_share_dates if d in set(trading_dates[-HISTORY_TRADING_DAYS:])]
    shares_history: list[dict[str, Any]] = []

    last_valid: dict[str, float] = {}
    prev_total_sh: float | None = None
    prev_by_style: dict[str, float] = {}

    for d_str in hist_dates:
        day_total_sh = 0.0
        day_flow_yi = 0.0
        style_sh: dict[str, float] = {g["key"]: 0.0 for g in STYLE_GROUPS}
        style_flow: dict[str, float] = {g["key"]: 0.0 for g in STYLE_GROUPS}

        # 记录前向填充，避免单只偶发缺数造成假跳变
        day_sh_map: dict[str, float] = {}
        for e in core_etfs:
            c = e["code"]
            val = shares_by_code[c].get(d_str)
            if val is None or val <= 0:
                val = last_valid.get(c, 0.0)
            else:
                last_valid[c] = val
            day_sh_map[c] = val
            day_total_sh += val
            style_sh[e["style"]] += val

        if prev_total_sh is not None:
            delta_sh_yi = round((day_total_sh - prev_total_sh) / 1e8, 2)
            # 估算单日资金净流入（亿元）= sum((今日份额 - 昨日份额) * 当日收盘价) / 1e8
            for e in core_etfs:
                c = e["code"]
                p_sh = prev_sh_map.get(c, 0.0)
                c_sh = day_sh_map.get(c, 0.0)
                if p_sh > 0 and c_sh > 0:
                    px = close_by_code.get(c, {}).get(d_str)
                    if not px:
                        # 找最近一个收盘价
                        c_dates = sorted(close_by_code.get(c, {}).keys())
                        px = close_by_code[c][c_dates[-1]] if c_dates else 0.0
                    flow = (c_sh - p_sh) * px / 1e8
                    day_flow_yi += flow
                    style_flow[e["style"]] += flow
        else:
            delta_sh_yi = 0.0
            day_flow_yi = 0.0

        shares_history.append(
            {
                "date": d_str,
                "total_shares_yi": round(day_total_sh / 1e8, 2),
                "delta_shares_yi": delta_sh_yi,
                "flow_est_yi": round(day_flow_yi, 2),
                "style_flow_yi": {k: round(v, 2) for k, v in style_flow.items()},
            }
        )
        prev_total_sh = day_total_sh
        prev_sh_map = day_sh_map

    # 核心池分时累积对比曲线
    intraday_core = {
        "slots": INTRADAY_SLOTS,
        "avg20_cum_yi": [round(v, 2) for v in core_avg20_cum_acc],
        "today_cum_yi": [
            round(core_today_cum_acc[i], 2) if core_today_has_slot[i] else None
            for i in range(len(INTRADAY_SLOTS))
        ],
    }

    if progress_cb:
        progress_cb("正在同步中央重大会议与政策催化复盘数据...")
    policy_payload = build_policy_payload(shares_history, latest_trade_date)

    snapshot = {
        "generated_at": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "elapsed_sec": round(time.time() - t0, 2),
        "trade_date": latest_trade_date,
        "latest_official_share_date": latest_official_share_date,
        "prev_official_share_date": prev_official_share_date,
        "sources": {
            "realtime": "腾讯公开行情 (qt.gtimg.cn)",
            "daily_kline": "腾讯新版日 K (proxy.finance.qq.com)",
            "intraday_5m": "新浪 5 分钟 K 线 (quotes.sina.cn)",
            "official_shares": "上交所官网 (SSE) & 深交所官网 (SZSE) 官方日度 ETF 份额",
            "policy_events": "中国政府网 (gov.cn) & 新浪宏观/7×24（按雪球高关注会议白名单筛选）",
        },
        "huijin_basis": "2025年报中央汇金（含汇金资管）前十大持有人口径",
        "style_groups": STYLE_GROUPS,
        "intraday_core": intraday_core,
        "policy": policy_payload,
        "items": items,
        "shares_history": shares_history,
    }

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    snap_json = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"))
    SNAPSHOT_PATH.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")

    # 同步写入纯静态发布目录 web/data/（兼容 EdgeOne Pages / Cloudflare Pages / 双击离线打开）
    STATIC_SNAPSHOT_JS.parent.mkdir(parents=True, exist_ok=True)
    STATIC_SNAPSHOT_JS.write_text(f"window.SNAPSHOT = {snap_json};\n", encoding="utf-8")
    STATIC_SNAPSHOT_JSON.write_text(snap_json, encoding="utf-8")
    conn.close()
    return snapshot


def _f(v: Any) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


if __name__ == "__main__":
    def _log(msg: str) -> None:
        print(f"[{dt.datetime.now().strftime('%H:%M:%S')}] {msg}", flush=True)

    snap = build_snapshot(progress_cb=_log)
    _log(
        f"完成！交易日={snap['trade_date']}，官方份额最新日={snap['latest_official_share_date']}，"
        f"历史序列={len(snap['shares_history'])} 个交易日，耗时 {snap['elapsed_sec']}s -> {SNAPSHOT_PATH}"
    )
