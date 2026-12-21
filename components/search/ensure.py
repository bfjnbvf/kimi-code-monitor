#!/usr/bin/env python3
"""全文搜索 SessionStart 钩子：会话开始/恢复时确保搜索服务在线（幂等，静默失败）。"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import Request, urlopen

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from process_utils import process_command

KIMI_HOME = Path(os.environ.get("KIMI_CODE_HOME", Path.home() / ".kimi-code"))
DATA_DIR = KIMI_HOME / "kcm/search/data"
SUPERVISOR_STATE = DATA_DIR / "supervisor.json"
SUPERVISOR = HERE / "supervisor.py"


def client_pid():
    instances = KIMI_HOME / "server/instances"
    if not instances.exists():
        return None
    candidates = []
    for file in instances.glob("*.json"):
        try:
            data = json.loads(file.read_text(encoding="utf-8"))
            pid = int(data.get("pid"))
            heartbeat = float(data.get("heartbeat_at", 0))
            if data.get("product") != "kimi-code-desktop" or time.time() - heartbeat > 300:
                continue
            if "Kimi Code" not in process_command(pid):
                continue
            candidates.append((heartbeat, pid))
        except (OSError, ValueError, TypeError):
            continue
    return max(candidates)[1] if candidates else None


def read_control_state():
    try:
        state = json.loads(SUPERVISOR_STATE.read_text(encoding="utf-8"))
        if state.get("origin") and state.get("token"):
            return state
    except (OSError, ValueError):
        pass
    return None


def wake(state):
    request = Request(state["origin"] + "/wake", headers={"X-Search-Token": state["token"]})
    with urlopen(request, timeout=15) as response:
        return json.loads(response.read().decode("utf-8"))


def main():
    try:
        state = read_control_state()
        if not state or str(SUPERVISOR) not in process_command(state.get("pid", 0)):
            state = None
            pid = client_pid()
            if not pid:
                return
            subprocess.Popen(
                [sys.executable, str(SUPERVISOR), "--client-pid", str(pid), "--data-dir", str(DATA_DIR), "--sessions", str(KIMI_HOME / "sessions")],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            for _ in range(50):
                state = read_control_state()
                if state:
                    break
                time.sleep(0.1)
        if state:
            wake(state)
    except Exception:
        pass


if __name__ == "__main__":
    main()
