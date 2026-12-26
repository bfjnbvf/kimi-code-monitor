#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import Request, urlopen

try:
    import tomllib
except ImportError:
    tomllib = None

COMPONENT = Path(__file__).resolve().parent
sys.path.insert(0, str(COMPONENT))
from process_utils import (
    command_tokens,
    find_instance_pids,
    instance_lock,
    is_our_instance_process,
    list_process_commands,
    process_alive,
    process_command,
    terminate_pids,
)

KIMI_HOME = Path(os.environ.get("KIMI_CODE_HOME", Path.home() / ".kimi-code"))
DATA_DIR = KIMI_HOME / "kcm/search/data"
RUNTIME_DIR = KIMI_HOME / "kcm/search/runtime"
STATE = DATA_DIR / "service.json"
SUPERVISOR_STATE = DATA_DIR / "supervisor.json"
LOCK_PATH = DATA_DIR / "supervisor.lock"
SUPERVISOR_SCRIPT = RUNTIME_DIR / "supervisor.py"
SERVICE_SCRIPT = RUNTIME_DIR / "service.py"
LEGACY_DATA_DIR = COMPONENT.parents[1] / "working/search-index"
LOADER_SRC = "/kcm-search/loader.js"
CONFIG_TOML = KIMI_HOME / "config.toml"
HOOK_BEGIN = "# kcm-search:begin"
HOOK_END = "# kcm-search:end"


def component_version():
    try:
        data = json.loads((COMPONENT / "component.json").read_text(encoding="utf-8"))
        version = data.get("version")
        return version if isinstance(version, str) else ""
    except (OSError, ValueError):
        return ""


def atomic_write(path, content, mode=None):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    if mode is None:
        mode = 0o600 if path.name in ("config.js", "config.toml") else 0o644
    try:
        with open(temporary, "w", encoding="utf-8", newline="") as handle:
            handle.write(content)
            handle.flush()
        temporary.chmod(mode)
        os.replace(temporary, path)
    except Exception:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def unlink_quietly(path):
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _state_script_markers(path, expected_script):
    parent = Path(path).parent
    if Path(expected_script).name.startswith("supervisor"):
        return [{"--data-dir": str(parent)}]
    return [{"--state": str(path)}, {"--index": str(parent / "sessions.sqlite3")}]


def stop_from_state(path, expected_script):
    path = Path(path)
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return
    except (OSError, ValueError):
        unlink_quietly(path)
        return
    if not isinstance(state, dict):
        unlink_quietly(path)
        return
    markers = _state_script_markers(path, expected_script)

    def verify(pid):
        if pid <= 0 or pid == os.getpid():
            return False
        return is_our_instance_process(pid, expected_script, markers)

    try:
        pid = int(state["pid"])
        if verify(pid):
            sigterm = getattr(signal, "SIGTERM", 15)
            sigkill = getattr(signal, "SIGKILL", sigterm)
            try:
                os.kill(pid, sigterm)
            except OSError:
                pass
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                if not verify(pid):
                    break
                time.sleep(0.05)
            if verify(pid):
                try:
                    os.kill(pid, sigkill)
                except OSError:
                    pass
    except (OSError, ValueError, TypeError, KeyError):
        pass
    unlink_quietly(path)


def _instance_pairs():
    pairs = []
    sup_scripts = [SUPERVISOR_SCRIPT, COMPONENT / "supervisor.py"]
    svc_scripts = [SERVICE_SCRIPT, COMPONENT / "service.py"]
    for script in sup_scripts:
        pairs.append((script, {"--data-dir": str(DATA_DIR)}))
        pairs.append((script, {"--data-dir": str(LEGACY_DATA_DIR)}))
    for script in svc_scripts:
        pairs.append((script, {"--state": str(STATE)}))
        pairs.append((script, {"--index": str(DATA_DIR / "sessions.sqlite3")}))
        pairs.append((script, {"--state": str(LEGACY_DATA_DIR / "service.json")}))
        pairs.append((script, {"--index": str(LEGACY_DATA_DIR / "sessions.sqlite3")}))
    return pairs


def stop_instance_children(extra_pids=()):
    pairs = _instance_pairs()
    commands = list_process_commands()

    def verify(pid):
        if pid <= 0 or pid == os.getpid():
            return False
        return any(is_our_instance_process(pid, script, markers) for script, markers in pairs)

    pids = set()
    for raw_pid in extra_pids:
        try:
            pid = int(raw_pid)
        except (TypeError, ValueError):
            continue
        if verify(pid):
            pids.add(pid)
    for pid in commands:
        if pid == os.getpid():
            continue
        tokens = command_tokens(pid)
        if any(is_our_instance_process(tokens, script, markers) for script, markers in pairs):
            pids.add(pid)

    terminate_pids(sorted(pids), timeout=3.0, verify=verify)


def stop_services():
    stop_from_state(SUPERVISOR_STATE, SUPERVISOR_SCRIPT)
    stop_from_state(STATE, SERVICE_SCRIPT)
    stop_from_state(LEGACY_DATA_DIR / "supervisor.json", COMPONENT / "supervisor.py")
    stop_from_state(LEGACY_DATA_DIR / "service.json", COMPONENT / "service.py")
    stop_instance_children()


def migrate_legacy_data():
    DATA_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    DATA_DIR.chmod(0o700)
    if LEGACY_DATA_DIR.exists():
        LEGACY_DATA_DIR.chmod(0o700)
        for file in LEGACY_DATA_DIR.iterdir():
            if file.is_file() and not file.is_symlink():
                file.chmod(0o600)
    legacy_db = LEGACY_DATA_DIR / "sessions.sqlite3"
    target_db = DATA_DIR / "sessions.sqlite3"
    if legacy_db.exists() and legacy_db != target_db and not target_db.exists():
        source = sqlite3.connect(f"file:{legacy_db}?mode=ro", uri=True)
        target = sqlite3.connect(target_db)
        try:
            source.backup(target)
        finally:
            target.close()
            source.close()
        target_db.chmod(0o600)
    legacy_token = LEGACY_DATA_DIR / "service.token"
    target_token = DATA_DIR / "service.token"
    if legacy_token.exists() and legacy_token != target_token and not target_token.exists():
        shutil.copyfile(legacy_token, target_token)
        target_token.chmod(0o600)


def copy_runtime():
    RUNTIME_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    RUNTIME_DIR.chmod(0o700)
    for name in ("service.py", "supervisor.py", "search_sessions_probe.py", "process_utils.py", "ensure.py"):
        target = RUNTIME_DIR / name
        temporary = RUNTIME_DIR / f".{name}.tmp-{os.getpid()}"
        shutil.copyfile(COMPONENT / name, temporary)
        temporary.chmod(0o600)
        os.replace(temporary, target)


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


def request_json(url, token, timeout=3):
    request = Request(url, headers={"X-Search-Token": token})
    with urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def read_control_state():
    try:
        state = json.loads(SUPERVISOR_STATE.read_text(encoding="utf-8"))
        if state.get("origin") and state.get("token"):
            return state
    except (OSError, ValueError):
        pass
    return None


def _running_supervisor_state():
    state = read_control_state()
    if not state:
        return None
    pid = state.get("pid", 0)
    if process_alive(pid) and str(SUPERVISOR_SCRIPT) in process_command(pid):
        return state
    return None


def _stop_supervisor_tree(state):
    extra_pids = []
    try:
        sup_pid = int(state.get("pid") or 0)
    except (TypeError, ValueError):
        sup_pid = 0
    if sup_pid > 0 and is_our_instance_process(
        sup_pid, SUPERVISOR_SCRIPT, {"--data-dir": str(DATA_DIR)}
    ):
        extra_pids.append(sup_pid)
    stop_instance_children(extra_pids)
    unlink_quietly(SUPERVISOR_STATE)
    unlink_quietly(STATE)


def ensure_service():
    try:
        with instance_lock(LOCK_PATH, timeout=4.0):
            state = _running_supervisor_state()
            target_client = client_pid()
            if state is not None and target_client is not None:
                try:
                    current_client = int(state.get("client_pid") or 0)
                except (TypeError, ValueError):
                    current_client = 0
                if current_client != target_client:
                    _stop_supervisor_tree(state)
                    state = None
            if not state:
                if not target_client:
                    raise RuntimeError("未找到运行中的 Kimi Code 客户端")
                unlink_quietly(SUPERVISOR_STATE)
                command = [
                    sys.executable, str(SUPERVISOR_SCRIPT),
                    "--client-pid", str(target_client), "--data-dir", str(DATA_DIR), "--sessions", str(KIMI_HOME / "sessions"),
                ]
                if os.environ.get("KCM_SEARCH_CONTROL_PORT"):
                    command += ["--control-port", str(int(os.environ["KCM_SEARCH_CONTROL_PORT"]))]
                if os.environ.get("KCM_SEARCH_SERVICE_PORT"):
                    command += ["--service-port", str(int(os.environ["KCM_SEARCH_SERVICE_PORT"]))]
                subprocess.Popen(
                    command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
                )
                for _ in range(50):
                    state = _running_supervisor_state()
                    if state:
                        break
                    time.sleep(0.1)
    except TimeoutError as error:
        raise RuntimeError("搜索守护进程启动锁获取超时") from error
    if not state:
        raise RuntimeError("搜索守护进程启动超时")
    result = request_json(state["origin"] + "/wake", state["token"], timeout=15)
    if not result.get("ok"):
        raise RuntimeError(result.get("error") or "搜索服务启动失败")
    return {"origin": result["origin"], "token": result["token"], "controlOrigin": state["origin"]}


def strip_search_tags(html):
    return re.sub(r"\s*<script\b[^>]*\bsrc=([\"'])/kcm-search/(?:config\.js|loader\.js)(?:\?[^\"']*)?\1[^>]*></script>", "", html)


def hook_block():
    if sys.platform.startswith("win"):
        command = '"{}" "{}"'.format(sys.executable, str(RUNTIME_DIR / "ensure.py"))
    else:
        command = f"{shlex.quote(sys.executable)} {shlex.quote(str(RUNTIME_DIR / 'ensure.py'))}"
    return (
        f"\n{HOOK_BEGIN}\n"
        "[[hooks]]\n"
        "event = \"SessionStart\"\n"
        f"command = {json.dumps(command, ensure_ascii=False)}\n"
        "timeout = 30\n"
        f"{HOOK_END}\n"
    )


def _decode_toml_key_token(token):
    if token.startswith("'"):
        return token[1:-1]
    inner = token[1:-1]
    out = []
    i = 0
    simple = {"b": "\b", "t": "\t", "n": "\n", "f": "\f", "r": "\r", '"': '"', "\\": "\\"}
    while i < len(inner):
        ch = inner[i]
        if ch == "\\" and i + 1 < len(inner):
            nxt = inner[i + 1]
            if nxt in simple:
                out.append(simple[nxt])
                i += 2
                continue
            if nxt == "u" and i + 6 <= len(inner):
                try:
                    out.append(chr(int(inner[i + 2:i + 6], 16)))
                    i += 6
                    continue
                except ValueError:
                    pass
            if nxt == "U" and i + 10 <= len(inner):
                try:
                    out.append(chr(int(inner[i + 2:i + 10], 16)))
                    i += 10
                    continue
                except ValueError:
                    pass
        out.append(ch)
        i += 1
    return "".join(out)


def first_key_token(text):
    s = text.lstrip()
    if not s:
        return None, ""
    if s[0] in ('"', "'"):
        quote = s[0]
        if s.startswith('"""') or s.startswith("'''"):
            return None, s
        j = 1
        while j < len(s):
            if quote == '"' and s[j] == "\\":
                j += 2
                continue
            if s[j] == quote:
                return _decode_toml_key_token(s[:j + 1]), s[j + 1:].lstrip()
            j += 1
        return None, s
    match = re.match(r"[A-Za-z0-9_-]+", s)
    if match:
        return match.group(0), s[match.end():].lstrip()
    return None, s


def strip_strings_and_comments(content):
    lines = []
    triple = None
    square_depth = 0
    curly_depth = 0
    for raw_line in content.split("\n"):
        if raw_line.endswith("\r"):
            raw_line = raw_line[:-1]
        parts = []
        i = 0
        n = len(raw_line)
        value_context = False
        in_header = False
        line_started = False
        while i < n:
            ch = raw_line[i]
            if triple is not None:
                if triple == '"""' and ch == "\\":
                    i += 2
                    continue
                if raw_line.startswith(triple, i):
                    run = 3
                    while i + run < n and raw_line[i + run] == triple[0]:
                        run += 1
                    if run >= 3:
                        triple = None
                        value_context = True
                        i += run
                        continue
                i += 1
                continue
            if ch in " \t":
                parts.append(ch)
                i += 1
                continue
            if raw_line.startswith('"""', i) or raw_line.startswith("'''", i):
                triple = raw_line[i:i + 3]
                i += 3
                value_context = True
                line_started = True
                continue
            if ch == "#":
                break
            if ch in ('"', "'"):
                quote = ch
                j = i + 1
                while j < n:
                    if quote == '"' and raw_line[j] == "\\":
                        j += 2
                        continue
                    if raw_line[j] == quote:
                        j += 1
                        break
                    j += 1
                is_key_str = (not value_context) and (in_header or (square_depth == 0 and curly_depth == 0))
                if is_key_str:
                    parts.append(raw_line[i:j])
                i = j
                line_started = True
                continue
            if ch == "[":
                if square_depth == 0 and curly_depth == 0 and not line_started:
                    in_header = True
                square_depth += 1
                line_started = True
                parts.append(ch)
                i += 1
                continue
            if ch == "]":
                square_depth = max(0, square_depth - 1)
                if in_header and square_depth == 0:
                    in_header = False
                line_started = True
                parts.append(ch)
                i += 1
                continue
            if ch == "{":
                curly_depth += 1
                line_started = True
                parts.append(ch)
                i += 1
                continue
            if ch == "}":
                curly_depth = max(0, curly_depth - 1)
                line_started = True
                parts.append(ch)
                i += 1
                continue
            if ch == "=" and not in_header and square_depth == 0 and curly_depth == 0:
                value_context = True
            parts.append(ch)
            line_started = True
            i += 1
        lines.append("".join(parts))
    return lines


def _parse_table_header(stripped):
    if not stripped.startswith("["):
        return None
    is_array = stripped.startswith("[[")
    open_len = 2 if is_array else 1
    close_token = "]]" if is_array else "]"
    i = open_len
    n = len(stripped)
    while i < n:
        ch = stripped[i]
        if ch in ("'", '"'):
            quote = ch
            i += 1
            closed = False
            while i < n:
                if quote == '"' and stripped[i] == "\\":
                    i += 2
                    continue
                if stripped[i] == quote:
                    i += 1
                    closed = True
                    break
                i += 1
            if not closed:
                return None
            continue
        if stripped.startswith(close_token, i):
            if stripped[i + len(close_token):].strip(" \t"):
                return None
            return is_array, stripped[open_len:i]
        i += 1
    return None


def _parse_key_path(text):
    keys = []
    n = len(text)
    pos = 0
    while True:
        while pos < n and text[pos] in " \t":
            pos += 1
        if pos >= n:
            return keys, False
        ch = text[pos]
        if ch in ("'", '"'):
            quote = ch
            j = pos + 1
            while j < n:
                if quote == '"' and text[j] == "\\":
                    j += 2
                    continue
                if text[j] == quote:
                    break
                j += 1
            if j >= n:
                return keys, False
            keys.append(_decode_toml_key_token(text[pos:j + 1]))
            pos = j + 1
        else:
            match = re.match(r"[A-Za-z0-9_-]+", text[pos:])
            if not match:
                return keys, False
            keys.append(match.group(0))
            pos += match.end()
        while pos < n and text[pos] in " \t":
            pos += 1
        if pos >= n:
            return keys, True
        if text[pos] != ".":
            return keys, False
        pos += 1


def _advance_bracket_depth(line, square_depth, curly_depth):
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if ch in ('"', "'"):
            quote = ch
            i += 1
            while i < n:
                if quote == '"' and line[i] == "\\":
                    i += 2
                    continue
                if line[i] == quote:
                    i += 1
                    break
                i += 1
            continue
        if ch == "[":
            square_depth += 1
        elif ch == "]":
            square_depth = max(0, square_depth - 1)
        elif ch == "{":
            curly_depth += 1
        elif ch == "}":
            curly_depth = max(0, curly_depth - 1)
        i += 1
    return square_depth, curly_depth


def check_hooks_compatible(content):
    in_root = True
    hooks_aot = False
    square_depth = 0
    curly_depth = 0
    for line in strip_strings_and_comments(content):
        stripped = line.strip()
        if not stripped:
            continue
        at_top_level = square_depth == 0 and curly_depth == 0
        if at_top_level and stripped.startswith("["):
            header = _parse_table_header(stripped)
            if header is not None:
                in_root = False
                is_array_table, inner = header
                keys, ok = _parse_key_path(inner)
                if ok and keys and keys[0] == "hooks":
                    if len(keys) == 1:
                        if not is_array_table:
                            raise RuntimeError("config.toml 存在 hooks 普通表定义，与追加 [[hooks]] 格式冲突；请改为 [[hooks]] 表格式或手动合并钩子")
                        hooks_aot = True
                    elif not hooks_aot:
                        raise RuntimeError("config.toml 存在 hooks 普通表或子表定义，与追加 [[hooks]] 格式冲突；请改为 [[hooks]] 表格式或手动合并钩子")
                elif not ok and "hooks" in inner:
                    raise RuntimeError("config.toml 存在无法解析的 hooks 表头，与追加 [[hooks]] 格式冲突")
                continue
        if in_root and at_top_level:
            key, rest = first_key_token(stripped)
            if key == "hooks" and (rest.startswith("=") or rest.startswith(".")):
                raise RuntimeError("config.toml 根表使用了内联或点键 hooks，追加 [[hooks]] 会生成非法 TOML；请改为 [[hooks]] 表格式或手动合并钩子")
        square_depth, curly_depth = _advance_bracket_depth(line, square_depth, curly_depth)


def _split_physical_lines(text):
    raw = text.split("\n")
    lines = [piece + "\n" for piece in raw[:-1]]
    if raw[-1]:
        lines.append(raw[-1])
    return lines


def _hook_line_info(text):
    lines = _split_physical_lines(text)
    code_lines = strip_strings_and_comments(text)
    info = []
    triple = None
    for idx, raw in enumerate(lines):
        starts_in_triple = triple is not None
        line = raw[:-1] if raw.endswith("\n") else raw
        if line.endswith("\r"):
            line = line[:-1]
        i = 0
        n = len(line)
        comment_hash = None
        while i < n:
            ch = line[i]
            if triple is not None:
                if triple == '"""' and ch == "\\":
                    i += 2
                    continue
                if line.startswith(triple, i):
                    run = 3
                    while i + run < n and line[i + run] == triple[0]:
                        run += 1
                    triple = None
                    i += run
                    continue
                i += 1
                continue
            if line.startswith('"""', i) or line.startswith("'''", i):
                triple = line[i:i + 3]
                i += 3
                continue
            if ch == "#":
                comment_hash = i
                break
            if ch in ('"', "'"):
                quote = ch
                j = i + 1
                while j < n:
                    if quote == '"' and line[j] == "\\":
                        j += 2
                        continue
                    if line[j] == quote:
                        j += 1
                        break
                    j += 1
                i = j
                continue
            i += 1
        kind = None
        if comment_hash is not None and not line[:comment_hash].strip():
            comment = line[comment_hash:].strip()
            if comment == HOOK_BEGIN:
                kind = "begin"
            elif comment == HOOK_END:
                kind = "end"
        code = code_lines[idx] if idx < len(code_lines) else ""
        info.append((kind, code, line.strip(), starts_in_triple))
    return lines, info


def _is_hooks_array_header(code):
    stripped = code.strip()
    header = _parse_table_header(stripped) if stripped else None
    if header is None:
        return False
    is_array_table, inner = header
    if not is_array_table:
        return False
    keys, ok = _parse_key_path(inner)
    return ok and keys == ["hooks"]


HOOK_KEY_LINE_RE = re.compile(r"^(?:event|command|timeout)[ \t]*=")
HOOK_EVENT_RE = re.compile(r"^event[ \t]*=[ \t]*(?:\"SessionStart\"|'SessionStart')[ \t]*(?:#.*)?$")
HOOK_TIMEOUT_LINE_RE = re.compile(r"^timeout[ \t]*=")
HOOK_COMMAND_LINE_RE = re.compile(r"^command[ \t]*=")
HOOK_EVENT_LINE_RE = re.compile(r"^event[ \t]*=")


def _is_valid_full_hook_body(info, begin_idx, end_idx):
    seen_table = False
    for k in range(begin_idx + 1, end_idx):
        kind, code, _raw, _in_str = info[k]
        if kind is not None:
            return False
        stripped = code.strip()
        if not stripped:
            continue
        if not seen_table:
            if not _is_hooks_array_header(code):
                return False
            seen_table = True
            continue
        if not HOOK_KEY_LINE_RE.match(stripped):
            return False
    return seen_table


def _partial_hook_end(info, begin_idx):
    length = len(info)
    j = begin_idx + 1
    last_consumed = j
    seen_table = False
    seen_event = False
    seen_command = False
    runtime_text = str(RUNTIME_DIR)
    while j < length:
        kind, code, raw_stripped, starts_in_triple = info[j]
        if kind is not None or starts_in_triple:
            break
        stripped = code.strip()
        if not stripped:
            j += 1
            continue
        if not seen_table and not seen_event and not seen_command and _is_hooks_array_header(code):
            seen_table = True
            last_consumed = j + 1
            j += 1
            continue
        if HOOK_EVENT_LINE_RE.match(stripped) and not seen_event:
            if not seen_table and not HOOK_EVENT_RE.match(raw_stripped):
                break
            seen_event = True
        elif HOOK_COMMAND_LINE_RE.match(stripped) and not seen_command:
            if not (seen_table or seen_event or "ensure.py" in raw_stripped or runtime_text in raw_stripped):
                break
            seen_command = True
        elif HOOK_TIMEOUT_LINE_RE.match(stripped) and seen_command:
            j += 1
            last_consumed = j
            break
        else:
            break
        j += 1
        last_consumed = j
    return last_consumed


def _can_remove_marked_range(info, begin_idx, end_idx):
    seen_table = False
    for k in range(begin_idx + 1, end_idx):
        kind, code, _raw, starts_in_triple = info[k]
        if kind is not None:
            return False
        if starts_in_triple:
            continue
        stripped = code.strip()
        if not stripped:
            continue
        if stripped.startswith("["):
            if not seen_table and _is_hooks_array_header(code):
                seen_table = True
                continue
            return False
    return True


def _locate_hook_segments(text):
    lines, info = _hook_line_info(text)
    offsets = []
    pos = 0
    for line in lines:
        offsets.append(pos)
        pos += len(line)
    offsets.append(pos)
    segments = []
    i = 0
    count = len(lines)
    while i < count:
        kind = info[i][0]
        if kind == "begin":
            m = i + 1
            while m < count and info[m][0] is None:
                m += 1
            if m < count and info[m][0] == "end" and (
                _is_valid_full_hook_body(info, i, m)
                or _can_remove_marked_range(info, i, m)
            ):
                segments.append((i, m + 1, _is_valid_full_hook_body(info, i, m)))
                i = m + 1
                continue
            end = _partial_hook_end(info, i)
            segments.append((i, max(end, i + 1), False))
            i = max(end, i + 1)
            continue
        if kind == "end":
            segments.append((i, i + 1, False))
        i += 1
    return segments, offsets


def _splice_segments(text, offsets, segments, replace_first_full=None):
    parts = []
    cursor = 0
    replaced = False
    for s, e, is_full in segments:
        start, end = offsets[s], offsets[e]
        parts.append(text[cursor:start])
        if replace_first_full is not None and is_full and not replaced:
            parts.append(replace_first_full)
            replaced = True
        cursor = end
    parts.append(text[cursor:])
    return "".join(parts)


def _assert_toml_parses(text):
    if tomllib is None:
        return
    try:
        tomllib.loads(text)
    except ValueError as error:
        raise RuntimeError(f"config.toml 钩子块处理后不是合法 TOML，已拒绝写盘：{error}") from error


def precheck_hook_config():
    try:
        with open(CONFIG_TOML, "r", encoding="utf-8", newline="") as handle:
            content = handle.read()
    except FileNotFoundError:
        return False
    segments, _ = _locate_hook_segments(content)
    if any(is_full for _, _, is_full in segments):
        return True
    check_hooks_compatible(content)
    return False


def ensure_hook():
    newline_block = hook_block().strip("\n")
    if not CONFIG_TOML.is_file():
        initial = hook_block().lstrip("\n")
        _assert_toml_parses(initial)
        atomic_write(CONFIG_TOML, initial, mode=0o600)
        return
    with open(CONFIG_TOML, "r", encoding="utf-8", newline="") as handle:
        content = handle.read()
    segments, offsets = _locate_hook_segments(content)
    has_full = any(is_full for _, _, is_full in segments)
    newline = "\r\n" if "\r\n" in content else "\n"
    block = newline_block.replace("\n", newline)
    if has_full and len(segments) == 1:
        s, e, _ = segments[0]
        existing = content[offsets[s]:offsets[e]].replace("\r\n", "\n").strip("\n")
        if existing == newline_block:
            return
    if has_full:
        next_content = _splice_segments(
            content, offsets, segments, replace_first_full=block + newline
        )
    else:
        cleaned = _splice_segments(content, offsets, segments)
        next_content = (cleaned.rstrip("\r\n") + newline + newline + block + newline) if cleaned.strip() else (block + newline)
    check_hooks_compatible(next_content)
    _assert_toml_parses(next_content)
    if next_content == content:
        return
    mode = stat.S_IMODE(CONFIG_TOML.stat().st_mode)
    backup = CONFIG_TOML.with_name(CONFIG_TOML.name + ".bak-kcs")
    if not backup.exists():
        atomic_write(backup, content, mode=mode)
    atomic_write(CONFIG_TOML, next_content, mode=mode)


def read_hook_block_text():
    try:
        with open(CONFIG_TOML, "r", encoding="utf-8", newline="") as handle:
            content = handle.read()
    except FileNotFoundError:
        return None
    segments, offsets = _locate_hook_segments(content)
    for s, e, is_full in segments:
        if is_full:
            return content[offsets[s]:offsets[e]].rstrip("\r\n")
    return None


def remove_hook():
    try:
        handle = open(CONFIG_TOML, "r", encoding="utf-8", newline="")
    except FileNotFoundError:
        return
    with handle:
        content = handle.read()
    segments, offsets = _locate_hook_segments(content)
    if not segments:
        return
    next_content = _splice_segments(content, offsets, segments)
    _assert_toml_parses(next_content)
    if next_content == content:
        return
    mode = stat.S_IMODE(CONFIG_TOML.stat().st_mode)
    atomic_write(CONFIG_TOML, next_content, mode=mode)


def install(dist, quiet=False):
    index = dist / "index.html"
    if not index.exists():
        raise RuntimeError(f"未找到 {index}")
    html = index.read_text(encoding="utf-8")
    if "</head>" not in html:
        raise RuntimeError("index.html 缺少 </head>")

    had_hook = precheck_hook_config()
    ensure_hook()
    try:
        stop_services()
        migrate_legacy_data()
        copy_runtime()
        state = ensure_service()

        backup = dist / "index.html.bak-kcs"
        if not backup.exists():
            shutil.copy2(index, backup)
        payload = dist / "kcm-search"
        payload.mkdir(parents=True, exist_ok=True)
        loader_target = payload / "loader.js"
        shutil.copy2(COMPONENT / "frontend/loader.js", loader_target)
        config = {
            "origin": state["origin"],
            "controlOrigin": state["controlOrigin"],
            "token": state["token"],
        }
        config_body = json.dumps(config)
        version = hashlib.sha256(loader_target.read_bytes() + config_body.encode("utf-8")).hexdigest()[:8]
        atomic_write(payload / "config.js", "window.__KCS_CONFIG = " + json.dumps({**config, "version": version}) + ";\n")
        component = component_version()
        if component:
            atomic_write(payload / "VERSION", component + "\n")
        tags = f'      <script src="/kcm-search/config.js?v={version}"></script>\n      <script src="{LOADER_SRC}?v={version}"></script>'
        atomic_write(index, strip_search_tags(html).replace("</head>", tags + "</head>", 1))
    except Exception:
        if not had_hook:
            try:
                remove_hook()
            except Exception:
                pass
        raise
    if not quiet:
        print(f"已安装全文搜索组件（{version}），备份：{backup}")
        print(f"运行目录：{RUNTIME_DIR}；数据目录：{DATA_DIR}（更新与卸载均保留数据）")


def uninstall(dist, quiet=False):
    remove_hook()
    index = dist / "index.html"
    backup = dist / "index.html.bak-kcs"
    if index.exists():
        current = index.read_text(encoding="utf-8")
        stripped = strip_search_tags(current)
        next_html = stripped
        if backup.exists():
            backup_html = backup.read_text(encoding="utf-8")
            if stripped.replace("\r\n", "\n") == strip_search_tags(backup_html).replace("\r\n", "\n"):
                next_html = backup_html
        if next_html != current:
            atomic_write(index, next_html)
    backup.unlink(missing_ok=True)
    shutil.rmtree(dist / "kcm-search", ignore_errors=True)
    stop_services()
    shutil.rmtree(RUNTIME_DIR, ignore_errors=True)
    if not quiet:
        print("已卸载全文搜索组件并停止本地服务；索引、令牌和筛选设置已保留")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", type=Path, default=Path("/Applications/Kimi Code.app"))
    parser.add_argument("--uninstall", action="store_true")
    args = parser.parse_args()
    dist = args.app / "Contents/Resources/desktop-dist"
    if args.uninstall:
        uninstall(dist)
    else:
        install(dist)


if __name__ == "__main__":
    main()
