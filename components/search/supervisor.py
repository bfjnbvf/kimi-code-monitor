#!/usr/bin/env python3
import json
import os
import secrets
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from service import ensure_token, secure_json_write
from process_utils import process_alive, process_command

COMPONENT = Path(__file__).resolve().parent
KIMI_HOME = Path(os.environ.get("KIMI_CODE_HOME", Path.home() / ".kimi-code"))
DEFAULT_DATA = KIMI_HOME / "kcm/search/data"


def alive(pid):
    return process_alive(pid)


class Supervisor:
    def __init__(self, args):
        self.args = args
        self.data = args.data_dir
        self.state = self.data / "service.json"
        self.control_state = self.data / "supervisor.json"
        self.child = None
        self.started_at = 0.0
        self.failures = 0
        self.next_start = 0.0
        self.stopping = False
        self.lock = threading.Lock()
        self.token = ensure_token(self.data / "service.token")

    def spawn(self):
        self.child = subprocess.Popen([
            sys.executable,
            str(COMPONENT / "service.py"),
            "--client-pid", str(self.args.client_pid),
            "--idle-seconds", str(self.args.idle_seconds),
            "--sessions", str(self.args.sessions),
            "--index", str(self.data / "sessions.sqlite3"),
            "--state", str(self.state),
            "--port", str(self.args.service_port),
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        self.started_at = time.time()

    def read_state(self):
        try:
            state = json.loads(self.state.read_text(encoding="utf-8"))
            if state.get("origin") and state.get("token") == self.token:
                if self.child and state.get("pid") != self.child.pid:
                    return None
                return state
        except (OSError, ValueError):
            pass
        return None

    def wake(self):
        with self.lock:
            if self.stopping:
                raise RuntimeError("守护进程正在停止")
            if self.child and self.child.poll() is not None:
                self.child = None
                self.state.unlink(missing_ok=True)
            if self.child is None:
                self.next_start = 0.0
                self.spawn()
        for _ in range(100):
            state = self.read_state()
            if state:
                return state
            if self.child and self.child.poll() is not None:
                break
            time.sleep(0.1)
        raise RuntimeError("搜索服务启动超时")

    def tick(self):
        with self.lock:
            now = time.time()
            if self.child and self.child.poll() is not None:
                returncode = self.child.returncode
                self.child = None
                self.state.unlink(missing_ok=True)
                if returncode == 0:
                    self.failures = 0
                    self.next_start = 0.0
                else:
                    if now - self.started_at > 60:
                        self.failures = 0
                    self.failures += 1
                    self.next_start = now + min(60, 2 ** self.failures) if self.failures <= 5 else 0
            if self.child and now - self.started_at > 60:
                self.failures = 0
            if self.child is None and self.next_start and now >= self.next_start:
                self.spawn()
                self.next_start = 0.0

    def stop(self):
        if self.stopping:
            return
        self.stopping = True
        if self.child and self.child.poll() is None:
            self.child.terminate()
            try:
                self.child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.child.kill()
        self.state.unlink(missing_ok=True)
        self.control_state.unlink(missing_ok=True)


class ControlHandler(BaseHTTPRequestHandler):
    server_version = "KCSS/0.2"

    def log_message(self, *_args):
        return

    def _send(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        if self.headers.get("Origin") == "app://renderer":
            self.send_header("Access-Control-Allow-Origin", "app://renderer")
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Allow-Headers", "X-Search-Token")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send({"ok": True})

    def do_GET(self):
        try:
            token_bytes = self.headers.get("X-Search-Token", "").encode("latin-1")
        except UnicodeEncodeError:
            token_bytes = b""
        expected = self.server.supervisor.token.encode("utf-8")
        if not secrets.compare_digest(token_bytes, expected):
            self._send({"error": "unauthorized"}, 401)
            return
        if self.path == "/health":
            self._send({"ok": True, "pid": os.getpid(), "client_pid": self.server.supervisor.args.client_pid})
            return
        if self.path != "/wake":
            self._send({"error": "not_found"}, 404)
            return
        try:
            state = self.server.supervisor.wake()
            self._send({"ok": True, "origin": state["origin"], "token": state["token"]})
        except RuntimeError as error:
            self._send({"ok": False, "error": str(error)}, 503)


def healthy_control_supervisor(data_dir, script_path):
    try:
        state = json.loads((data_dir / "supervisor.json").read_text(encoding="utf-8"))
        pid = int(state.get("pid") or 0)
    except (OSError, ValueError, TypeError):
        return False
    if pid <= 0 or pid == os.getpid() or not process_alive(pid):
        return False
    command = process_command(pid)
    if str(script_path) in command:
        return True
    return False


def main():
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--client-pid", type=int, required=True)
    parser.add_argument("--idle-seconds", type=float, default=3600)
    parser.add_argument("--sessions", type=Path, default=KIMI_HOME / "sessions")
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA)
    parser.add_argument("--service-port", type=int, default=17893)
    parser.add_argument("--control-port", type=int, default=17894)
    args = parser.parse_args()

    supervisor = Supervisor(args)
    args.data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    args.data_dir.chmod(0o700)
    try:
        control = ThreadingHTTPServer(("127.0.0.1", args.control_port), ControlHandler)
    except OSError as error:
        if healthy_control_supervisor(args.data_dir, COMPONENT / "supervisor.py"):
            return
        print(f"搜索守护进程控制端口 {args.control_port} 被占用，且无法确认为健康同实例：{error}", file=sys.stderr)
        sys.exit(1)
    control.supervisor = supervisor
    secure_json_write(supervisor.control_state, {
        "origin": f"http://127.0.0.1:{control.server_port}",
        "token": supervisor.token,
        "pid": os.getpid(),
        "client_pid": args.client_pid,
    })
    threading.Thread(target=control.serve_forever, daemon=True).start()

    def stop(*_args):
        supervisor.stop()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        while not supervisor.stopping and alive(args.client_pid):
            supervisor.tick()
            time.sleep(1)
    finally:
        supervisor.stop()
        control.shutdown()
        control.server_close()


if __name__ == "__main__":
    main()
