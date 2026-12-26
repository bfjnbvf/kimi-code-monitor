#!/usr/bin/env python3
import json
import math
import os
import secrets
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

COMPONENT = Path(__file__).resolve().parent
sys.path.insert(0, str(COMPONENT))
import search_sessions_probe as probe
from process_utils import process_alive

KIMI_HOME = Path(os.environ.get("KIMI_CODE_HOME", Path.home() / ".kimi-code"))
DEFAULT_DATA = KIMI_HOME / "kcm/search/data"
DEFAULT_INDEX = DEFAULT_DATA / "sessions.sqlite3"
DEFAULT_STATE = DEFAULT_DATA / "service.json"


def secure_json_write(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.parent.chmod(0o700)
    temporary = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    temporary.write_text(json.dumps(payload), encoding="utf-8")
    temporary.chmod(0o600)
    os.replace(temporary, path)
    path.chmod(0o600)


def ensure_token(path):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.parent.chmod(0o700)
    try:
        token = path.read_text(encoding="utf-8").strip()
        if token:
            path.chmod(0o600)
            return token
    except FileNotFoundError:
        pass
    token = secrets.token_urlsafe(24)
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(token)
        return token
    except FileExistsError:
        return path.read_text(encoding="utf-8").strip()


class SearchHandler(BaseHTTPRequestHandler):
    server_version = "KCS/0.2"

    def log_message(self, *_args):
        return

    def _send(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if self.headers.get("Origin") == "app://renderer":
            self.send_header("Access-Control-Allow-Origin", "app://renderer")
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "X-Search-Token, Content-Type")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _log_request(self, path, authenticated):
        log_path = self.server.index_path.parent / "service.log"
        if log_path.exists() and log_path.stat().st_size > 256_000:
            os.replace(log_path, log_path.with_suffix(".log.1"))
        with open(log_path, "a", encoding="utf-8") as log:
            log.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {path} auth={authenticated}\n")
        log_path.chmod(0o600)

    def do_OPTIONS(self):
        self._send({"ok": True})

    def do_GET(self):
        parsed = urlparse(self.path)
        try:
            token_bytes = self.headers.get("X-Search-Token", "").encode("latin-1")
        except UnicodeEncodeError:
            token_bytes = b""
        authenticated = secrets.compare_digest(token_bytes, self.server.token.encode("utf-8"))
        self._log_request(parsed.path, authenticated)
        if not authenticated:
            self._send({"error": "unauthorized"}, 401)
            return
        self.server.last_request = time.time()
        try:
            self._handle_get(parsed, parse_qs(parsed.query))
        except (ValueError, TypeError) as error:
            self._send({"error": f"invalid_request: {error}"}, 400)
        except (OSError, sqlite3.Error) as error:
            self._send({"error": f"service_unavailable: {error}"}, 503)
        except Exception as error:
            self._send({"error": f"internal_error: {error}"}, 500)

    def _handle_get(self, parsed, query):
        if parsed.path == "/health":
            db = probe.open_db(self.server.index_path)
            try:
                self._send({"ok": True, "stats": probe.stats(db, self.server.index_path)})
            finally:
                db.close()
            return
        if parsed.path == "/reindex":
            result = run_index(self.server)
            self._send({"ok": True, "result": result})
            return
        if parsed.path == "/search":
            limit = max(1, min(int(query.get("limit", ["30"])[0]), 100))
            offset = int(query.get("offset", ["0"])[0])
            if offset < 0:
                raise ValueError("offset 必须是非负整数")
            days = None if query.get("days", ["all"])[0] == "all" else float(query["days"][0])
            from_ts = float(query["from"][0]) if query.get("from") else None
            to_ts = float(query["to"][0]) if query.get("to") else None
            for value in (days, from_ts, to_ts):
                if value is not None and (not math.isfinite(value) or value < 0):
                    raise ValueError("时间参数必须是非负有限数")
            if from_ts is not None and to_ts is not None and from_ts > to_ts:
                raise ValueError("开始时间不能晚于结束时间")
            status = query.get("status", ["all"])[0]
            scope = query.get("scope", ["all"])[0]
            role = query.get("role", ["all"])[0]
            if status not in ("all", "open", "done") or scope not in ("all", "content", "title") or role not in ("all", "user", "assistant"):
                raise ValueError("状态、搜索范围或消息角色无效")
            db = probe.open_db(self.server.index_path)
            try:
                rows, total = probe.search_page(
                    db,
                    query.get("q", [""])[0],
                    limit,
                    days,
                    status,
                    query.get("workspace", [None])[0],
                    scope,
                    from_ts,
                    to_ts,
                    offset,
                    role,
                )
                self._send({
                    "ok": True,
                    "total": total,
                    "limit": limit,
                    "offset": offset,
                    "has_more": offset + len(rows) < total,
                    "results": [
                        {
                            "session_id": row[0],
                            "title": row[1],
                            "workspace": row[2],
                            "role": row[3],
                            "ts": row[4],
                            "archived": bool(row[5]),
                            "snippet": row[6],
                            "other_matches": count - 1,
                        }
                        for row, count in rows
                    ],
                })
            finally:
                db.close()
            return
        self._send({"error": "not_found"}, 404)


def run_index(server):
    with server.reindex_cond:
        if server.reindex_in_progress:
            while server.reindex_in_progress:
                server.reindex_cond.wait()
            if server.reindex_last_error is not None:
                raise RuntimeError(server.reindex_last_error)
            return server.reindex_last_result
        server.reindex_in_progress = True
        server.reindex_last_error = None
    try:
        with server.index_lock:
            db = probe.open_db(server.index_path)
            try:
                result = probe.index_files(db, server.sessions_root, None)
            finally:
                db.close()
    except Exception as error:
        with server.reindex_cond:
            server.reindex_last_result = None
            server.reindex_last_error = str(error) or error.__class__.__name__
        raise
    else:
        with server.reindex_cond:
            server.reindex_last_result = result
            server.reindex_last_error = None
        return result
    finally:
        with server.reindex_cond:
            server.reindex_in_progress = False
            server.reindex_cond.notify_all()


def main():
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--sessions", type=Path, default=KIMI_HOME / "sessions")
    parser.add_argument("--index", type=Path, default=DEFAULT_INDEX)
    parser.add_argument("--state", type=Path, default=DEFAULT_STATE)
    parser.add_argument("--idle-seconds", type=float, default=3600)
    parser.add_argument("--client-pid", type=int, required=True)
    parser.add_argument("--port", type=int, default=17893)
    args = parser.parse_args()

    token = ensure_token(args.index.parent / "service.token")
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), SearchHandler)
    except OSError:
        server = ThreadingHTTPServer(("127.0.0.1", 0), SearchHandler)
    server.token = token
    server.index_path = args.index
    server.sessions_root = args.sessions
    server.last_request = time.time()
    server.index_lock = threading.Lock()
    server.reindex_cond = threading.Condition()
    server.reindex_in_progress = False
    server.reindex_last_result = None
    server.reindex_last_error = None
    secure_json_write(args.state, {
        "origin": f"http://127.0.0.1:{server.server_port}",
        "token": token,
        "pid": os.getpid(),
    })

    def warmup():
        try:
            run_index(server)
        except Exception:
            return

    threading.Thread(target=warmup, daemon=True).start()

    def idle_watch():
        while True:
            time.sleep(min(30, max(0.1, args.idle_seconds / 4)))
            if not process_alive(args.client_pid):
                server.shutdown()
                return
            if time.time() - server.last_request > args.idle_seconds:
                server.shutdown()
                return

    threading.Thread(target=idle_watch, daemon=True).start()
    try:
        server.serve_forever()
    finally:
        try:
            state = json.loads(args.state.read_text(encoding="utf-8"))
            if state.get("pid") == os.getpid():
                args.state.unlink(missing_ok=True)
        except (OSError, ValueError):
            pass
        server.server_close()


if __name__ == "__main__":
    main()
