"""国家队宽基 ETF 监控标的池与核心参数配置。"""

from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
WEB_DIR = BASE_DIR / "web"
DB_PATH = DATA_DIR / "shares_cache.sqlite"
SNAPSHOT_PATH = DATA_DIR / "snapshot.json"
STATIC_SNAPSHOT_JS = WEB_DIR / "data" / "snapshot.js"
STATIC_SNAPSHOT_JSON = WEB_DIR / "data" / "snapshot.json"

# 核心阈值配置
STRONG_SIGNAL_RATIO = 1.8   # 同时点成交额放大倍数 >= 1.8x 为强信号
MID_SIGNAL_RATIO = 1.3      # 1.3x ~ 1.8x 为异动观察信号
TAIL_SIGNAL_RATIO = 1.5     # 尾盘 14:30-15:00 占比 >= 20日均值 1.5x 为尾盘异动
AUTO_REFRESH_SEC = 20       # 盘中前端轮询间隔（秒）
HISTORY_TRADING_DAYS = 250  # 历史份额回溯交易日数（约1年）

# 宽基风格阵营顺序（用于投研升级版“托大盘 vs 救小盘”结构透视）
STYLE_GROUPS = [
    {"key": "hs300", "label": "沪深300", "desc": "核心权重护盘主力"},
    {"key": "sz50_fin", "label": "上证50 / 180 / 金融", "desc": "蓝筹权重压舱石"},
    {"key": "zz500", "label": "中证500", "desc": "中盘成长承接"},
    {"key": "zz1000", "label": "中证1000", "desc": "小盘流动性防线"},
    {"key": "kc_cyb", "label": "科创50 / 创业板", "desc": "硬科技与双创情绪"},
    {"key": "broad_other", "label": "中证800 / 深证100", "desc": "跨市场宽基补充"},
]

# 24 只跟踪 ETF（20 只核心「汪汪队重点关注」+ 4 只「扩展观察」）
# huijin_yi: 2025年报中央汇金持仓（亿份），用于默认排序与参考标识
ETF_UNIVERSE = [
    # --- 核心池：20 只（按 2025 年报中央汇金持仓降序）---
    {"code": "510300", "exchange": "sh", "name": "沪深300ETF华泰柏瑞", "index": "沪深300", "style": "hs300", "group": "core", "huijin_yi": 735.13},
    {"code": "510310", "exchange": "sh", "name": "沪深300ETF易方达", "index": "沪深300", "style": "hs300", "group": "core", "huijin_yi": 558.94},
    {"code": "510050", "exchange": "sh", "name": "上证50ETF华夏", "index": "上证50", "style": "sz50_fin", "group": "core", "huijin_yi": 487.59},
    {"code": "510330", "exchange": "sh", "name": "沪深300ETF华夏", "index": "沪深300", "style": "hs300", "group": "core", "huijin_yi": 420.28},
    {"code": "159919", "exchange": "sz", "name": "沪深300ETF嘉实", "index": "沪深300", "style": "hs300", "group": "core", "huijin_yi": 354.98},
    {"code": "512100", "exchange": "sh", "name": "中证1000ETF南方", "index": "中证1000", "style": "zz1000", "group": "core", "huijin_yi": 221.69},
    {"code": "588080", "exchange": "sh", "name": "科创50ETF易方达", "index": "科创50", "style": "kc_cyb", "group": "core", "huijin_yi": 216.07},
    {"code": "159915", "exchange": "sz", "name": "创业板ETF易方达", "index": "创业板指", "style": "kc_cyb", "group": "core", "huijin_yi": 170.20},
    {"code": "510500", "exchange": "sh", "name": "中证500ETF南方", "index": "中证500", "style": "zz500", "group": "core", "huijin_yi": 142.17},
    {"code": "159845", "exchange": "sz", "name": "中证1000ETF华夏", "index": "中证1000", "style": "zz1000", "group": "core", "huijin_yi": 137.26},
    {"code": "560010", "exchange": "sh", "name": "中证1000ETF广发", "index": "中证1000", "style": "zz1000", "group": "core", "huijin_yi": 105.50},
    {"code": "510180", "exchange": "sh", "name": "上证180ETF华安", "index": "上证180", "style": "sz50_fin", "group": "core", "huijin_yi": 52.32},
    {"code": "159629", "exchange": "sz", "name": "中证1000ETF富国", "index": "中证1000", "style": "zz1000", "group": "core", "huijin_yi": 36.34},
    {"code": "510230", "exchange": "sh", "name": "金融ETF国泰", "index": "上证180金融", "style": "sz50_fin", "group": "core", "huijin_yi": 25.64},
    {"code": "159922", "exchange": "sz", "name": "中证500ETF嘉实", "index": "中证500", "style": "zz500", "group": "core", "huijin_yi": 23.11},
    {"code": "512500", "exchange": "sh", "name": "中证500ETF华夏", "index": "中证500", "style": "zz500", "group": "core", "huijin_yi": 20.51},
    {"code": "515800", "exchange": "sh", "name": "中证800ETF汇添富", "index": "中证800", "style": "broad_other", "group": "core", "huijin_yi": 13.08},
    {"code": "159952", "exchange": "sz", "name": "创业板ETF广发", "index": "创业板指", "style": "kc_cyb", "group": "core", "huijin_yi": 10.91},
    {"code": "588050", "exchange": "sh", "name": "科创50ETF工银", "index": "科创50", "style": "kc_cyb", "group": "core", "huijin_yi": 9.70},
    {"code": "159901", "exchange": "sz", "name": "深证100ETF易方达", "index": "深证100", "style": "broad_other", "group": "core", "huijin_yi": 7.19},
    # --- 扩展观察池：4 只（高规模/高流动，不计入核心池合计与信号判断）---
    {"code": "588000", "exchange": "sh", "name": "科创50ETF华夏", "index": "科创50", "style": "kc_cyb", "group": "watch", "huijin_yi": 0.0},
    {"code": "159338", "exchange": "sz", "name": "中证A500ETF国泰", "index": "中证A500", "style": "broad_other", "group": "watch", "huijin_yi": 0.0},
    {"code": "512050", "exchange": "sh", "name": "A500ETF华夏", "index": "中证A500", "style": "broad_other", "group": "watch", "huijin_yi": 0.0},
    {"code": "159339", "exchange": "sz", "name": "A500ETF银华", "index": "中证A500", "style": "broad_other", "group": "watch", "huijin_yi": 0.0},
]

# 48 个 5 分钟交易时点标签（09:35 ~ 11:30, 13:05 ~ 15:00）
INTRADAY_SLOTS = [
    *(f"{h:02d}:{m:02d}" for h, m in (
        [(9, m) for m in range(35, 60, 5)]
        + [(10, m) for m in range(0, 60, 5)]
        + [(11, m) for m in range(0, 35, 5)]
        + [(13, m) for m in range(5, 60, 5)]
        + [(14, m) for m in range(0, 60, 5)]
        + [(15, 0)]
    ))
]
