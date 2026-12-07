"""中央重大会议与宏观政策催化监测模块（含每日未来日程自动巡检与转正引擎）。

功能：
1. 读取 policy_events.json 中经雪球高互动热度验证的 S 级 / A 级重大会议里程碑与未来政策日历；
2. 每日自动巡检中国政府网（gov.cn）与多路新浪财经宏观/7×24 快讯：
   - 自动捕捉未来重磅会议的官宣精准日期（“将于/定于/拟于 X月X日召开”），自动升级为「已官宣 + 倒计时天数」；
   - 自动发现新官宣的 S/A 级会议（如国新办金融/财政重磅发布会、中央财经委/金融委会议、稳市国常会）并加入未来日历；
   - 当日程中的会议实际召开并发布官方通稿时，自动将其从「未来日历」转正至「历史里程碑」，在资金图上自动打点；
   - 自动将更新结果持久化回写 policy_events.json，供 GitHub Actions 长期滚动维护；
3. 基于 shares_history（沪深交易所官方日度份额与资金流），自动量化计算每场重大会议的：
   - 会前 3 个交易日净流入（pre3_flow_yi）
   - 会议当日净流入（day_flow_yi）
   - 会后 3 个交易日净流入（post3_flow_yi）
   - 7 日窗口总流入及主力宽基方向（top_style）
"""

from __future__ import annotations

import datetime as dt
import json
import re
from typing import Any

import requests

from config import BASE_DIR, STYLE_GROUPS

POLICY_FILE = BASE_DIR / "policy_events.json"

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"
)

BJT = dt.timezone(dt.timedelta(hours=8))

# 严格的高层会议/重磅金融政策白名单规则（雪球投资人定价敏感度筛选，过滤普通行政文件）
S_TIER_KEYWORDS = [
    "中共中央政治局会议",
    "政治局会议",
    "中央经济工作会议",
    "全国两会",
    "政府工作报告",
    "五中全会",
    "四中全会",
    "三中全会",
    "中央金融工作会议",
]

A_TIER_KEYWORDS = [
    "国务院常务会议",
    "国常会",
    "中央财经委员会",
    "中央金融委员会",
    "陆家嘴论坛",
    "类平准基金",
    "平准基金",
    "稳市机制",
    "国家队",
    "中央汇金",
    "国新办发布会",
    "国务院新闻办公室",
    "适度宽松的货币政策",
    "更加积极的财政政策",
    "更加积极有效的财政政策",
    "央行降准",
    "央行降息",
    "中长期资金入市",
    "互换便利",
]

# 新官宣的未来会议自动发现白名单（必须同时命中高频资本市场相关词，防噪音）
NEW_UPCOMING_RULES = [
    ("中央经济工作会议", "经济工作会", "S", "中央经济工作会议", None),
    ("中央金融工作会议", "金融工作会", "S", "中央金融工作会议", None),
    ("中央财经委员会", "中央财经委", "A", "高层经济会议", None),
    ("中央金融委员会", "中央金融委", "A", "高层金融会议", None),
    ("陆家嘴论坛", "陆家嘴论坛", "A", "金融监管发声", None),
    ("国务院新闻办公室", "国新办发布会", "A", "部委重磅发布", ("央行", "人民银行", "证监会", "财政部", "发改委", "金融监管", "资本市场", "货币政策", "稳经济")),
    ("国新办", "国新办发布会", "A", "部委重磅发布", ("央行", "人民银行", "证监会", "财政部", "发改委", "金融监管", "资本市场", "货币政策", "稳经济")),
]

EXCLUDE_KEYWORDS = [
    "自然保护区",
    "风景名胜区",
    "残疾预防",
    "文化遗产",
    "跨境赌博",
    "基金会管理",
    "中医药传统",
    "体育赛事",
    "节假日安排",
    "硕士研究生",
    "地市书记",
    "供电",
    "文旅",
    "省道",
    "土特产",
    "农业农村部",
    "生态环境部",
    "气象局",
]

STYLE_LABEL_MAP = {g["key"]: g["label"] for g in STYLE_GROUPS}

# 匹配“将于/定于/拟于 2026年12月10日至11日”或“于12月10日在北京举行”
FUTURE_DATE_RE = re.compile(
    r"(?:将于|定于|拟于|确定于|计划于)\s*(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})日"
    r"(?:[至到\-—](?:(20\d{2})年)?(?:(\d{1,2})月)?(\d{1,2})日)?"
)
HELD_DATE_RE = re.compile(
    r"(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})日(?:[至到\-—](?:(\d{1,2})月)?(\d{1,2})日)?"
    r"(?:在京|在北京|召开|举行)"
)


def _classify_notice(text: str) -> tuple[str, str] | None:
    if not text or any(bad in text for bad in EXCLUDE_KEYWORDS):
        return None
    for kw in S_TIER_KEYWORDS:
        if kw in text:
            cat = "政治局会议" if "政治局" in kw else ("中央经济工作会议" if "经济工作" in kw else "高层重大会议")
            return ("S", cat)
    for kw in A_TIER_KEYWORDS:
        if kw in text:
            if "国常会" in kw or "国务院常务" in kw:
                return ("A", "国常会")
            if "国新办" in kw or "国务院新闻办公室" in kw:
                if not any(fin in text for fin in ("央行", "人民银行", "证监会", "财政部", "发改委", "金融监管", "资本市场", "稳经济", "宏观")):
                    return None
                return ("A", "国新办重磅发布")
            if any(k in kw for k in ("平准", "稳市", "国家队", "汇金", "中长期资金", "互换便利")):
                return ("A", "资本市场稳市")
            return ("A", "宏观与金融政策")
    return None


def _parse_iso_date(year: int, month: int, day: int) -> str | None:
    try:
        return dt.date(year, month, day).isoformat()
    except ValueError:
        return None


def _extract_future_dates(text: str, ref_date: dt.date) -> tuple[str, str | None] | None:
    m = FUTURE_DATE_RE.search(text)
    if not m:
        return None
    y1 = int(m.group(1)) if m.group(1) else ref_date.year
    mo1, d1 = int(m.group(2)), int(m.group(3))
    # 若新闻在 12 月预告次年 1~3 月会议且未写年份，自动进位到下一年
    if not m.group(1) and ref_date.month >= 11 and mo1 <= 3:
        y1 += 1
    start_iso = _parse_iso_date(y1, mo1, d1)
    if not start_iso:
        return None
    end_iso = None
    if m.group(6):
        y2 = int(m.group(4)) if m.group(4) else y1
        mo2 = int(m.group(5)) if m.group(5) else mo1
        end_iso = _parse_iso_date(y2, mo2, int(m.group(6)))
    return start_iso, end_iso


def fetch_raw_policy_feeds() -> list[dict[str, Any]]:
    """拉取多路公开官方/财经快讯原始条目，供日程巡检与快讯展示复用。"""
    raw_items: list[dict[str, Any]] = []

    # 1. 新浪宏观滚动（国内宏观 1686 + 宏观专题 1687）
    for pageid, lid, media_fallback in [(155, 1686, "新浪宏观"), (155, 1687, "新浪宏观")]:
        try:
            r = requests.get(
                "https://feed.mix.sina.com.cn/api/roll/get",
                params={"pageid": pageid, "lid": lid, "num": 80, "page": 1},
                headers={"User-Agent": UA, "Referer": "https://finance.sina.com.cn/"},
                timeout=10,
            )
            if r.ok:
                for item in r.json().get("result", {}).get("data", []) or []:
                    ts = int(item.get("ctime") or 0)
                    if ts <= 0:
                        continue
                    d_obj = dt.datetime.fromtimestamp(ts, tz=BJT)
                    raw_items.append(
                        {
                            "date": d_obj.strftime("%Y-%m-%d"),
                            "time": d_obj.strftime("%m-%d %H:%M"),
                            "title": re.sub(r"\s+", " ", str(item.get("title", "")).strip()),
                            "summary": re.sub(r"\s+", " ", str(item.get("intro", "")).strip()),
                            "source": item.get("media_name") or media_fallback,
                            "url": item.get("url") or item.get("wapurl") or "",
                        }
                    )
        except Exception:
            pass

    # 2. 新浪财经 7×24 实时电报（极高时效性，官宣预告最先出现）
    try:
        r = requests.get(
            "https://zhibo.sina.com.cn/api/zhibo/feed",
            params={"page": 1, "page_size": 80, "zhibo_id": 152, "tag_id": 0, "dire": "f", "dpc": 1},
            headers={"User-Agent": UA, "Referer": "https://finance.sina.com.cn/"},
            timeout=10,
        )
        if r.ok:
            for item in r.json().get("result", {}).get("data", {}).get("feed", {}).get("list", []) or []:
                ctime = str(item.get("create_time", ""))
                d_str = ctime[:10] if len(ctime) >= 10 else ""
                t_str = ctime[5:16] if len(ctime) >= 16 else d_str
                raw_txt = re.sub(r"<[^>]+>", "", str(item.get("rich_text", ""))).strip()
                m = re.match(r"^【([^】]+)】(.*)$", raw_txt)
                title = m.group(1) if m else raw_txt[:50]
                body = m.group(2) if m else raw_txt
                raw_items.append(
                    {
                        "date": d_str,
                        "time": t_str,
                        "title": re.sub(r"\s+", " ", title.strip()),
                        "summary": re.sub(r"\s+", " ", body.strip()),
                        "source": "新浪7×24电报",
                        "url": item.get("docurl") or "https://finance.sina.com.cn/7x24/",
                    }
                )
    except Exception:
        pass

    # 3. 中国政府网官方文件推送 JSON
    try:
        r = requests.get("https://www.gov.cn/pushinfo/v150203/pushinfo.json", headers={"User-Agent": UA}, timeout=10)
        if r.ok:
            r.encoding = "utf-8"
            for item in r.json() or []:
                pub = str(item.get("pubDate", ""))[:10]
                raw_items.append(
                    {
                        "date": pub,
                        "time": pub[5:] if len(pub) >= 10 else pub,
                        "title": re.sub(r"\s+", " ", str(item.get("title", "")).strip()),
                        "summary": re.sub(r"\s+", " ", str(item.get("description", "")).strip()),
                        "source": item.get("author") or "中国政府网",
                        "url": item.get("link") or "https://www.gov.cn/",
                    }
                )
    except Exception:
        pass

    return raw_items


def filter_high_signal_notices(raw_items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    collected: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw_items:
        title = item.get("title", "")
        summary = item.get("summary", "")
        if len(title) < 8:
            continue
        hit = _classify_notice(title + " " + summary)
        if not hit:
            continue
        dedup_key = re.sub(r"[^\u4e00-\u9fa5a-zA-Z0-9]", "", title)[:22]
        if dedup_key in seen:
            continue
        seen.add(dedup_key)
        tier, category = hit
        collected.append(
            {
                "date": item.get("date", ""),
                "time": item.get("time", ""),
                "title": title[:86],
                "summary": summary[:160],
                "tier": tier,
                "category": category,
                "source": item.get("source", ""),
                "url": item.get("url", ""),
            }
        )
    collected.sort(key=lambda x: (x["date"], 1 if x["tier"] == "S" else 0, x["time"]), reverse=True)
    return collected[:12]


def sync_upcoming_and_milestones(
    cfg: dict[str, Any],
    raw_items: list[dict[str, Any]],
    today_bj: dt.date,
) -> tuple[dict[str, Any], bool]:
    """每日自动巡检未来会议日程：
    1) 捕捉官宣精准日期 -> 自动更新 upcoming_windows 并标记 confirmed=True；
    2) 发现新官宣的重磅会议/国新办金融发布会 -> 自动加入 upcoming_windows；
    3) 检测到已召开的官方通稿 -> 自动转正至 milestones（并在图表打点）。
    """
    changed = False
    upcoming: list[dict[str, Any]] = list(cfg.get("upcoming_windows", []))
    milestones: list[dict[str, Any]] = list(cfg.get("milestones", []))
    today_iso = today_bj.isoformat()

    for item in raw_items:
        full_txt = f"{item.get('title', '')} {item.get('summary', '')}"
        if any(bad in full_txt for bad in EXCLUDE_KEYWORDS):
            continue
        pub_date_str = item.get("date") or today_iso
        try:
            pub_dt = dt.date.fromisoformat(pub_date_str)
        except ValueError:
            pub_dt = today_bj

        # 只基于近 14 天内的最新消息更新日程，避免旧新闻干扰
        if (today_bj - pub_dt).days > 14:
            continue

        # A. 检测未来会议精准召开日期官宣（“将于/定于 X月X日”）
        future_span = _extract_future_dates(full_txt, pub_dt)
        if future_span:
            s_iso, e_iso = future_span
            if s_iso >= today_iso:
                matched_existing = False
                for w in upcoming:
                    kws = w.get("match_keywords") or [w.get("title", "")]
                    if any(kw and kw in full_txt for kw in kws):
                        matched_existing = True
                        # 仅当日期落在该窗口合理年份/时间附近才更新，避免误把2026年12月更新到2027年4月
                        w_end = w.get("window_end") or "2099-12-31"
                        if s_iso <= w_end:
                            new_label = f"{s_iso}" + (f" ~ {e_iso[5:]}" if e_iso and e_iso != s_iso else "") + "（已官宣）"
                            if w.get("exact_date") != s_iso or not w.get("confirmed"):
                                w["exact_date"] = s_iso
                                w["exact_end_date"] = e_iso
                                w["confirmed"] = True
                                w["window_label"] = new_label
                                if item.get("url"):
                                    w["source_url"] = item["url"]
                                changed = True
                        break

                # 若未命中现有窗口，检查是否属于新官宣的高层级重磅会议/国新办金融发布会
                if not matched_existing:
                    for kw, short_lbl, tier, cat, req_any in NEW_UPCOMING_RULES:
                        if kw in full_txt and (req_any is None or any(rk in full_txt for rk in req_any)):
                            new_id = f"{s_iso}-{short_lbl}"
                            if not any(w.get("id") == new_id or (w.get("exact_date") == s_iso and w.get("category") == cat) for w in upcoming):
                                label = f"{s_iso}" + (f" ~ {e_iso[5:]}" if e_iso and e_iso != s_iso else "") + "（已官宣）"
                                upcoming.append(
                                    {
                                        "id": new_id,
                                        "title": item.get("title", "")[:46],
                                        "short": short_lbl,
                                        "tier": tier,
                                        "category": cat,
                                        "window_label": label,
                                        "exact_date": s_iso,
                                        "exact_end_date": e_iso,
                                        "window_end": e_iso or s_iso,
                                        "confirmed": True,
                                        "match_keywords": [kw],
                                        "watch_note": (item.get("summary") or item.get("title") or "")[:110],
                                        "source_url": item.get("url") or None,
                                    }
                                )
                                changed = True
                            break

        # B. 检测预期中的 S/A 级会议是否已正式召开（自动转正至 milestones）
        # 若该条新闻正在预告未来日期（将于/定于 + 未来日期），绝不误判为已召开
        is_future_announcement = bool(future_span and future_span[0] > today_iso)
        if not is_future_announcement and any(v in full_txt for v in ("在北京举行", "在京举行", "召开会议", "闭幕", "公报")):
            for w in list(upcoming):
                kws = w.get("match_keywords") or []
                if not any(kw and kw in full_txt for kw in kws):
                    continue
                # 确认通稿日期落在该会议预期窗口临近时段（距 window_end <= 30 天）
                w_end_iso = w.get("window_end") or ""
                if w_end_iso:
                    try:
                        w_end_dt = dt.date.fromisoformat(w_end_iso)
                        if abs((pub_dt - w_end_dt).days) > 30:
                            continue
                    except ValueError:
                        pass
                held_date = w.get("exact_date") or pub_date_str
                held_end = w.get("exact_end_date")
                hm = HELD_DATE_RE.search(full_txt)
                if hm:
                    hy = int(hm.group(1)) if hm.group(1) else pub_dt.year
                    h_start = _parse_iso_date(hy, int(hm.group(2)), int(hm.group(3)))
                    if h_start and abs((dt.date.fromisoformat(h_start) - pub_dt).days) <= 7:
                        held_date = h_start
                        if hm.group(5):
                            h_end = _parse_iso_date(hy, int(hm.group(4)) if hm.group(4) else int(hm.group(2)), int(hm.group(5)))
                            if h_end:
                                held_end = h_end
                if held_date > today_iso:
                    continue

                if not any(m.get("id") == w.get("id") or (m.get("date") == held_date and m.get("category") == w.get("category")) for m in milestones):
                    milestones.append(
                        {
                            "id": w.get("id") or f"{held_date}-{w.get('short', 'meeting')}",
                            "date": held_date,
                            "end_date": held_end,
                            "short": w.get("short") or w.get("category") or "重大会议",
                            "title": w.get("title") or item.get("title", "")[:46],
                            "tier": w.get("tier") or "S",
                            "category": w.get("category") or "高层重大会议",
                            "summary": (item.get("summary") or item.get("title") or w.get("watch_note", ""))[:130],
                            "tags": ["自动归档", w.get("category") or "重大会议"],
                            "url": item.get("url") or "https://www.gov.cn/",
                        }
                    )
                    upcoming = [x for x in upcoming if x.get("id") != w.get("id")]
                    changed = True

    # 清理已经过期且已超过 window_end 的旧日程
    active_upcoming: list[dict[str, Any]] = []
    for w in upcoming:
        cutoff = w.get("exact_end_date") or w.get("exact_date") or w.get("window_end") or "2099-12-31"
        if cutoff >= today_iso:
            active_upcoming.append(w)
        else:
            changed = True

    # 按精准日期 / 窗口结束日期升序排列
    active_upcoming.sort(key=lambda w: w.get("exact_date") or w.get("window_end") or "2099-12-31")
    milestones.sort(key=lambda m: m.get("date") or "")

    cfg["upcoming_windows"] = active_upcoming
    cfg["milestones"] = milestones
    cfg["last_schedule_check"] = dt.datetime.now(tz=BJT).strftime("%Y-%m-%d %H:%M:%S")
    return cfg, changed


def enrich_milestones_with_flows(
    milestones: list[dict[str, Any]],
    shares_history: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """结合官方日度 ETF 资金流，量化计算每场会议前3日、当日、后3日的国家队真实资金流向。"""
    if not shares_history:
        return milestones

    dates = [h["date"] for h in shares_history]
    latest_share_date = dates[-1]
    enriched: list[dict[str, Any]] = []

    for ev in milestones:
        ev_date = ev["date"]
        anchor_idx = None
        for i, d in enumerate(dates):
            if d >= ev_date:
                anchor_idx = i
                break

        pre3_flow = None
        day_flow = None
        post3_flow = None
        window_total = None
        top_style = None
        top_style_yi = None
        pending_official = False

        if anchor_idx is not None:
            pre_slice = shares_history[max(0, anchor_idx - 3) : anchor_idx]
            day_rec = shares_history[anchor_idx]
            post_slice = shares_history[anchor_idx + 1 : min(len(shares_history), anchor_idx + 4)]

            pre3_flow = round(sum(x["flow_est_yi"] for x in pre_slice), 1) if pre_slice else 0.0
            day_flow = round(day_rec["flow_est_yi"], 1)
            post3_flow = round(sum(x["flow_est_yi"] for x in post_slice), 1) if post_slice else None
            window_recs = pre_slice + [day_rec] + post_slice
            window_total = round(sum(x["flow_est_yi"] for x in window_recs), 1)

            style_acc: dict[str, float] = {}
            for rec in window_recs:
                for sk, sv in (rec.get("style_flow_yi") or {}).items():
                    style_acc[sk] = style_acc.get(sk, 0.0) + float(sv)
            if style_acc:
                best_k, best_v = max(style_acc.items(), key=lambda kv: abs(kv[1]))
                if abs(best_v) >= 0.5:
                    top_style = STYLE_LABEL_MAP.get(best_k, best_k)
                    top_style_yi = round(best_v, 1)
        elif ev_date > latest_share_date:
            pending_official = True
            pre_slice = shares_history[-3:]
            pre3_flow = round(sum(x["flow_est_yi"] for x in pre_slice), 1) if pre_slice else 0.0
            window_total = pre3_flow
            style_acc = {}
            for rec in pre_slice:
                for sk, sv in (rec.get("style_flow_yi") or {}).items():
                    style_acc[sk] = style_acc.get(sk, 0.0) + float(sv)
            if style_acc:
                best_k, best_v = max(style_acc.items(), key=lambda kv: abs(kv[1]))
                if abs(best_v) >= 0.5:
                    top_style = STYLE_LABEL_MAP.get(best_k, best_k)
                    top_style_yi = round(best_v, 1)

        enriched.append(
            {
                **ev,
                "anchor_date": dates[anchor_idx] if anchor_idx is not None else latest_share_date,
                "pending_official": pending_official,
                "impact": {
                    "pre3_flow_yi": pre3_flow,
                    "day_flow_yi": day_flow,
                    "post3_flow_yi": post3_flow,
                    "window_total_yi": window_total,
                    "top_style": top_style,
                    "top_style_yi": top_style_yi,
                },
            }
        )

    return enriched


def _attach_countdowns(upcoming: list[dict[str, Any]], today_bj: dt.date) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for w in upcoming[:4]:
        cd = None
        if w.get("exact_date"):
            try:
                cd = (dt.date.fromisoformat(w["exact_date"]) - today_bj).days
            except ValueError:
                cd = None
        out.append({**w, "countdown_days": cd})
    return out


def build_policy_payload(
    shares_history: list[dict[str, Any]],
    trade_date: str,
    persist_changes: bool = True,
) -> dict[str, Any]:
    """构建完整的政策会议模块数据，自动巡检最新未来会议日程并写入 snapshot['policy']。"""
    cfg = {}
    if POLICY_FILE.is_file():
        cfg = json.loads(POLICY_FILE.read_text(encoding="utf-8"))

    today_bj = dt.datetime.now(tz=BJT).date()
    raw_items = fetch_raw_policy_feeds()
    cfg, changed = sync_upcoming_and_milestones(cfg, raw_items, today_bj)

    if persist_changes and POLICY_FILE.parent.exists():
        # 每次巡检更新 last_schedule_check；若有日程/官宣/转正变动一并持久化
        POLICY_FILE.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    live_notices = filter_high_signal_notices(raw_items)
    enriched_milestones = enrich_milestones_with_flows(cfg.get("milestones", []), shares_history)
    upcoming_view = _attach_countdowns(cfg.get("upcoming_windows", []), today_bj)

    return {
        "updated_at": cfg.get("last_schedule_check") or dt.datetime.now(tz=BJT).strftime("%Y-%m-%d %H:%M:%S"),
        "schedule_changed": changed,
        "methodology": cfg.get("methodology", ""),
        "milestones": enriched_milestones,
        "upcoming_windows": upcoming_view,
        "live_notices": live_notices,
    }


if __name__ == "__main__":
    from config import SNAPSHOT_PATH
    snap = json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8")) if SNAPSHOT_PATH.is_file() else {}
    res = build_policy_payload(snap.get("shares_history", []), snap.get("trade_date", ""), persist_changes=True)
    print(f"checked_at={res['updated_at']} milestones={len(res['milestones'])} upcoming={len(res['upcoming_windows'])} notices={len(res['live_notices'])}")
    for u in res["upcoming_windows"]:
        print(" [UP]", u["window_label"], "| confirmed=", u.get("confirmed"), "|", u["title"])
    for n in res["live_notices"][:5]:
        print(" [N]", n["date"], n["tier"], n["category"], "|", n["title"])
