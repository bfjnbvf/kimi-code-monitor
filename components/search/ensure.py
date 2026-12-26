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
from process_utils import (
    find_instance_pids,
    instance_lock,
    is_our_instance_process,
    process_alive,
    process_command,
    terminate_pids,
)

KIMI_HOME = Path(os.environ.get("KIMI_CODE_HOME", Path.home() / ".kimi-code"))
DATA_DIR = KIMI_HOME / "kcm/search/data"
RUNTIME_DIR = KIMI_HOME / "kcm/search/runtime"
SUPERVISOR_STATE = DATA_DIR / "supervisor.json"
SERVICE_STATE = DATA_DIR / "service.json"
SUPERVISOR = HERE / "supervisor.py"
LOCK_PATH = DATA_DIR / "supervisor.lock"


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


def running_supervisor_state():
    state = read_control_state()
    if not state:
        return None
    pid = state.get("pid", 0)
    if process_alive(pid) and str(SUPERVISOR) in process_command(pid):
        return state
    return None


def unlink_quietly(path):
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def stop_mismatched_instance(state):
    supervisor_scripts = list({str(p): p for p in (SUPERVISOR, RUNTIME_DIR / "supervisor.py")}.values())
    supervisor_markers = {"--data-dir": str(DATA_DIR)}
    service_scripts = [HERE / "service.py", RUNTIME_DIR / "service.py"]
    service_markers = [
        {"--state": str(SERVICE_STATE)},
        {"--index": str(DATA_DIR / "sessions.sqlite3")},
    ]

    def verify(pid):
        if pid <= 0 or pid == os.getpid():
            return False
        if any(is_our_instance_process(pid, script, supervisor_markers) for script in supervisor_scripts):
            return True
        return any(is_our_instance_process(pid, script, service_markers) for script in service_scripts)

    pids = {int(pid) for pid in find_instance_pids(service_scripts, service_markers) if verify(int(pid))}
    try:
        sup_pid = int(state.get("pid") or 0) if isinstance(state, dict) else 0
    except (TypeError, ValueError):
        sup_pid = 0
    if sup_pid > 0 and verify(sup_pid):
        pids.add(sup_pid)

    terminate_pids(sorted(pids), timeout=3.0, verify=verify)
    unlink_quietly(SUPERVISOR_STATE)
    unlink_quietly(SERVICE_STATE)


def wake(state):
    request = Request(state["origin"] + "/wake", headers={"X-Search-Token": state["token"]})
    with urlopen(request, timeout=15) as response:
        return json.loads(response.read().decode("utf-8"))


def main():
    try:
        try:
            with instance_lock(LOCK_PATH, timeout=4.0):
                target_client = client_pid()
                state = running_supervisor_state()
                if state is not None and target_client is not None:
                    try:
                        current_client = int(state.get("client_pid") or 0)
                    except (TypeError, ValueError):
                        current_client = 0
                    if current_client != target_client:
                        stop_mismatched_instance(state)
                        state = None
                if state is None:
                    if not target_client:
                        return
                    unlink_quietly(SUPERVISOR_STATE)
                    command = [sys.executable, str(SUPERVISOR), "--client-pid", str(target_client), "--data-dir", str(DATA_DIR), "--sessions", str(KIMI_HOME / "sessions")]
                    if os.environ.get("KCM_SEARCH_CONTROL_PORT"):
                        command += ["--control-port", str(int(os.environ["KCM_SEARCH_CONTROL_PORT"]))]
                    if os.environ.get("KCM_SEARCH_SERVICE_PORT"):
                        command += ["--service-port", str(int(os.environ["KCM_SEARCH_SERVICE_PORT"]))]
                    subprocess.Popen(
                        command,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        start_new_session=True,
                    )
                    for _ in range(50):
                        state = running_supervisor_state()
                        if state:
                            break
                        time.sleep(0.1)
        except TimeoutError:
            return
        if state:
            wake(state)
    except Exception:
        pass


if __name__ == "__main__":
    main()
