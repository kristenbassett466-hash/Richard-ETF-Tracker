"""国家队宽基 ETF 资金监控看板 —— 本地轻量 Web 服务与实时行情代理。

功能：
- 静态前端服务（web/index.html, style.css, app.js）
- GET  /api/snapshot        读取最新历史基线快照（含近 1 年官方份额序列）
- GET  /api/live            服务端代理拉取腾讯实时行情（无 CORS 限制，3 秒微缓存）
- POST /api/rebuild         在后台触发全量/增量更新（重新同步交易所份额 + 20日均额 + 分时曲线）
- GET  /api/rebuild/status  查询后台更新进度
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import mimetypes
import threading
import time
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from config import SNAPSHOT_PATH, WEB_DIR
from update_data import build_snapshot, fetch_tencent_realtime

# 实时行情 3 秒微缓存，避免多标签页频繁请求
_LIVE_LOCK = threading.Lock()
_LIVE_CACHE: dict[str, object] = {"ts": 0.0, "data": None}

# 后台重建任务状态
_REBUILD_LOCK = threading.Lock()
_REBUILD_STATE: dict[str, object] = {
    "running": False,
    "message": "空闲",
    "error": None,
    "started_at": None,
    "finished_at": None,
}


def _trigger_rebuild() -> bool:
    with _REBUILD_LOCK:
        if _REBUILD_STATE["running"]:
            return False
        _REBUILD_STATE["running"] = True
        _REBUILD_STATE["message"] = "正在启动数据同步..."
        _REBUILD_STATE["error"] = None
        _REBUILD_STATE["started_at"] = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        _REBUILD_STATE["finished_at"] = None

    def _worker() -> None:
        def _cb(msg: str) -> None:
            with _REBUILD_LOCK:
                _REBUILD_STATE["message"] = msg

        try:
            snap = build_snapshot(progress_cb=_cb)
            with _REBUILD_LOCK:
                _REBUILD_STATE["message"] = (
                    f"同步完成（交易日 {snap['trade_date']}，官方份额至 {snap['latest_official_share_date']}，"
                    f"耗时 {snap['elapsed_sec']}s）"
                )
                _REBUILD_STATE["finished_at"] = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        except Exception as exc:
            with _REBUILD_LOCK:
                _REBUILD_STATE["error"] = str(exc)
                _REBUILD_STATE["message"] = f"同步失败：{exc}"
                _REBUILD_STATE["finished_at"] = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        finally:
            with _REBUILD_LOCK:
                _REBUILD_STATE["running"] = False

    threading.Thread(target=_worker, daemon=True).start()
    return True


def _get_live_quotes(force: bool = False) -> dict[str, object]:
    now = time.time()
    with _LIVE_LOCK:
        if not force and _LIVE_CACHE["data"] is not None and (now - float(_LIVE_CACHE["ts"])) < 3.0:
            return _LIVE_CACHE["data"]  # type: ignore[return-value]
    quotes = fetch_tencent_realtime()
    payload = {
        "ok": True,
        "fetched_at": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "quotes": quotes,
    }
    with _LIVE_LOCK:
        _LIVE_CACHE["ts"] = now
        _LIVE_CACHE["data"] = payload
    return payload


class TrackerHandler(BaseHTTPRequestHandler):
    server_version = "NationalTeamETF/1.0"

    def log_message(self, format: str, *args: object) -> None:
        # 精简访问日志，仅保留 API 错误与重建日志
        if args and str(args[1]).startswith(("4", "5")):
            super().log_message(format, *args)

    def _send_json(self, obj: object, status: int = 200) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_file(self, path: Path) -> None:
        if not path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return
        ctype, _ = mimetypes.guess_type(str(path))
        if path.suffix == ".js":
            ctype = "application/javascript; charset=utf-8"
        elif path.suffix == ".css":
            ctype = "text/css; charset=utf-8"
        elif path.suffix == ".html":
            ctype = "text/html; charset=utf-8"
        data = path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/snapshot":
            if not SNAPSHOT_PATH.is_file():
                self._send_json({"ok": False, "error": "snapshot_missing"}, status=404)
                return
            try:
                raw = SNAPSHOT_PATH.read_bytes()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=500)
            return

        if path == "/api/live":
            force = "force=1" in (parsed.query or "")
            try:
                self._send_json(_get_live_quotes(force=force))
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=502)
            return

        if path == "/api/rebuild/status":
            with _REBUILD_LOCK:
                self._send_json({"ok": True, **_REBUILD_STATE})
            return

        # 静态资源映射
        if path in ("/", "/index.html"):
            self._send_file(WEB_DIR / "index.html")
            return
        rel = path.lstrip("/")
        if ".." in rel:
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        self._send_file(WEB_DIR / rel)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/rebuild":
            started = _trigger_rebuild()
            with _REBUILD_LOCK:
                self._send_json({"ok": True, "started": started, **_REBUILD_STATE})
            return
        self.send_error(HTTPStatus.NOT_FOUND)


def main() -> None:
    parser = argparse.ArgumentParser(description="国家队宽基 ETF 资金监控看板本地服务")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认 127.0.0.1）")
    parser.add_argument("--port", type=int, default=8765, help="监听端口（默认 8765）")
    parser.add_argument("--open", action="store_true", help="启动后自动打开系统浏览器")
    parser.add_argument("--update-first", action="store_true", help="若无快照或强制更新，启动前先跑一次数据同步")
    args = parser.parse_args()

    if args.update_first or not SNAPSHOT_PATH.is_file():
        print("正在初始化/更新最新历史基线与沪深交易所官方份额...", flush=True)
        build_snapshot(progress_cb=lambda m: print(f"  {m}", flush=True))

    server = ThreadingHTTPServer((args.host, args.port), TrackerHandler)
    url = f"http://{args.host}:{args.port}"
    print(f"\n[OK] 国家队 ETF 资金监控看板已启动：{url}", flush=True)
    print("     按 Ctrl+C 停止服务。\n", flush=True)

    if args.open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止。")
        server.server_close()


if __name__ == "__main__":
    main()
