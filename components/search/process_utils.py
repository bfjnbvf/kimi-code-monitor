import contextlib
import csv
import ctypes
import json
import os
import re
import shlex
import signal
import struct
import subprocess
import sys
import time
from pathlib import Path

try:
    import fcntl
except ImportError:
    fcntl = None

try:
    import msvcrt
except ImportError:
    msvcrt = None


def run_process(args, timeout=3):
    return subprocess.run(
        args,
        capture_output=True,
        text=True,
        errors="replace",
        timeout=timeout,
        check=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


@contextlib.contextmanager
def instance_lock(lock_path, timeout=5.0):
    lock_path = Path(lock_path)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    deadline = time.monotonic() + timeout
    locked = False
    try:
        while True:
            try:
                if os.name == "nt":
                    if msvcrt is None:
                        raise OSError("msvcrt is unavailable")
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                else:
                    if fcntl is None:
                        raise OSError("fcntl is unavailable")
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"获取搜索实例锁超时：{lock_path}")
                time.sleep(0.05)
        yield
    finally:
        if locked:
            try:
                if os.name == "nt":
                    if msvcrt is not None:
                        os.lseek(fd, 0, os.SEEK_SET)
                        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                elif fcntl is not None:
                    fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
        os.close(fd)


def windows_process_image(pid):
    result = run_process(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"])
    if result.returncode != 0:
        return ""
    for row in csv.reader(result.stdout.splitlines()):
        if len(row) >= 2 and row[1] == str(pid):
            return row[0].strip()
    return ""


def process_command(pid):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return ""
    if pid <= 0:
        return ""
    try:
        if os.name == "nt":
            result = run_process([
                "powershell",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $args[0]) | Select-Object -ExpandProperty CommandLine",
                str(pid),
            ])
            command = result.stdout.strip() if result.returncode == 0 else ""
            return command or windows_process_image(pid)
        result = run_process(["ps", "-p", str(pid), "-o", "command="])
        return result.stdout.strip() if result.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        return ""


def process_alive(pid):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            return bool(windows_process_image(pid))
        except (OSError, subprocess.TimeoutExpired):
            return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def list_process_commands():
    try:
        if os.name == "nt":
            result = run_process([
                "powershell",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-CimInstance Win32_Process -Filter \"Name like 'python%'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
            ], timeout=15)
            if result.returncode != 0 or not result.stdout.strip():
                return {}
            data = json.loads(result.stdout)
            items = data if isinstance(data, list) else [data]
            commands = {}
            for item in items:
                if not isinstance(item, dict):
                    continue
                try:
                    pid = int(item.get("ProcessId"))
                except (TypeError, ValueError):
                    continue
                commands[pid] = str(item.get("CommandLine") or "")
            return commands
        result = run_process(["ps", "-axo", "pid=,command="], timeout=5)
        if result.returncode != 0:
            return {}
        commands = {}
        for line in result.stdout.splitlines():
            parts = line.strip().split(None, 1)
            if len(parts) != 2:
                continue
            try:
                pid = int(parts[0])
            except ValueError:
                continue
            commands[pid] = parts[1]
        return commands
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return {}


def _norm_text(value):
    text = str(value)
    if os.name == "nt":
        return os.path.normcase(text).replace("\\", "/").lower()
    return text


def _tokenize_command(command):
    try:
        if os.name == "nt":
            tokens = shlex.split(command, posix=False)
            return [
                t[1:-1] if len(t) >= 2 and t[0] == t[-1] and t[0] in ("'", '"') else t
                for t in tokens
            ]
        return shlex.split(command, posix=True)
    except ValueError:
        return command.split()


def _same_script_path(left, right):
    try:
        lp = os.path.normcase(os.path.realpath(str(left)))
        rp = os.path.normcase(os.path.realpath(str(right)))
    except (OSError, ValueError, TypeError):
        return False
    return lp == rp


def _script_args(tokens, script_path):
    if not tokens or not script_path:
        return None
    i = 0
    base0 = os.path.basename(tokens[0]).lower()
    if base0 in ("env", "env.exe"):
        i = 1
        while i < len(tokens):
            tok = tokens[i]
            if tok.startswith("-") or ("=" in tok and not tok.startswith(("/", "\\"))):
                i += 1
            else:
                break
        if i >= len(tokens):
            return None
        base0 = os.path.basename(tokens[i]).lower()
    if _same_script_path(tokens[i], script_path):
        return tokens[i + 1:]
    if not base0.startswith("python"):
        return None
    i += 1
    while i < len(tokens):
        tok = tokens[i]
        if tok == "--":
            i += 1
            break
        if tok in ("-W", "-X"):
            i += 2
            continue
        if tok.startswith("-c") and not tok.startswith("--"):
            return None
        if tok.startswith("-m") and not tok.startswith("--"):
            return None
        if tok.startswith("-"):
            i += 1
            continue
        break
    if i >= len(tokens) or not _same_script_path(tokens[i], script_path):
        return None
    return tokens[i + 1:]


def _tokens_have_marker(args, flag, value):
    nflag = _norm_text(flag)
    nval = _norm_text(value)
    for idx, tok in enumerate(args):
        ntok = _norm_text(tok)
        if ntok == nflag and idx + 1 < len(args) and _norm_text(args[idx + 1]) == nval:
            return True
        if ntok == nflag + "=" + nval:
            return True
    return False


def _parse_procargs2_buffer(raw):
    if not raw or len(raw) < 4:
        return None
    try:
        argc = struct.unpack("=i", raw[:4])[0]
    except struct.error:
        return None
    if argc <= 0 or argc > 65536:
        return None
    nul = raw.find(b"\x00", 4)
    if nul < 0:
        return None
    pos = nul + 1
    n = len(raw)
    while pos < n and raw[pos] == 0:
        pos += 1
    argv = []
    for _ in range(argc):
        end = raw.find(b"\x00", pos)
        if end < 0:
            return None
        argv.append(raw[pos:end].decode("utf-8", errors="surrogateescape"))
        pos = end + 1
    return argv if argv else None


def _macos_process_argv(pid):
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        sysctl = libc.sysctl
        sysctl.argtypes = [
            ctypes.POINTER(ctypes.c_int), ctypes.c_uint,
            ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t),
            ctypes.c_void_p, ctypes.c_size_t,
        ]
        sysctl.restype = ctypes.c_int
    except (OSError, AttributeError):
        return None

    def _call(buf, size):
        mib = (ctypes.c_int * 3)(1, 49, int(pid))
        size_obj = ctypes.c_size_t(size)
        rc = sysctl(mib, 3, buf, ctypes.byref(size_obj), None, 0)
        return rc, size_obj.value

    try:
        rc, needed = _call(None, 0)
        size = int(needed) if rc == 0 and needed > 0 else 65536
        size = max(min(size, 16 * 1024 * 1024), 4096)
        for _ in range(2):
            buf = ctypes.create_string_buffer(size)
            rc, actual = _call(buf, size)
            if rc == 0 and actual > 0:
                return _parse_procargs2_buffer(buf.raw[:min(actual, size)])
            if size >= 16 * 1024 * 1024:
                break
            size *= 2
    except (OSError, ValueError, OverflowError):
        return None
    return None


def process_argv(pid):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return None
    if pid <= 0:
        return None
    if sys.platform.startswith("linux"):
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as handle:
                raw = handle.read()
        except OSError:
            return None
        if not raw:
            return None
        parts = raw.split(b"\x00")
        if parts and parts[-1] == b"":
            parts.pop()
        return [os.fsdecode(part) for part in parts] or None
    if sys.platform == "darwin":
        return _macos_process_argv(pid)
    return None


def command_tokens(command):
    if isinstance(command, (list, tuple)):
        return [str(item) for item in command] or None
    if isinstance(command, int) and not isinstance(command, bool):
        argv = process_argv(command)
        if argv:
            return argv
        text = process_command(command)
        return _tokenize_command(text) if text else None
    return _tokenize_command(command) if command else None


def is_our_instance_process(command, script_path, markers):
    if not command or not script_path:
        return False
    tokens = command_tokens(command)
    if not tokens:
        return False
    args = _script_args(tokens, script_path)
    if args is None:
        return False
    if isinstance(markers, dict):
        groups = [list(markers.items())]
    elif isinstance(markers, tuple) and len(markers) == 2 and isinstance(markers[0], str):
        groups = [[markers]]
    else:
        groups = []
        for item in markers:
            if isinstance(item, dict):
                groups.append(list(item.items()))
            else:
                groups.append([item])
    if not groups:
        return True
    for group in groups:
        if all(_tokens_have_marker(args, flag, value) for flag, value in group):
            return True
    return False


def find_instance_pids(script_paths, markers, commands=None, exclude_pid=None):
    live_scan = commands is None
    if live_scan:
        commands = list_process_commands()
    exclude = os.getpid() if exclude_pid is None else exclude_pid
    found = set()
    for pid, command in commands.items():
        if pid == exclude:
            continue
        target = command_tokens(pid) if live_scan else command
        for script in script_paths:
            if is_our_instance_process(target, script, markers):
                found.add(int(pid))
    return sorted(found)


def _pid_verified(verify, pid):
    if verify is None:
        return True
    try:
        return bool(verify(pid))
    except Exception:
        return False


def terminate_pids(pids, timeout=3.0, verify=None):
    sigterm = getattr(signal, "SIGTERM", 15)
    sigkill = getattr(signal, "SIGKILL", sigterm)
    remaining = set()
    for pid in pids:
        pid = int(pid)
        if pid <= 0 or pid == os.getpid() or not _pid_verified(verify, pid):
            continue
        try:
            os.kill(pid, sigterm)
            remaining.add(pid)
        except (OSError, ValueError):
            continue
    deadline = time.monotonic() + timeout
    while remaining and time.monotonic() < deadline:
        for pid in list(remaining):
            if not process_alive(pid):
                remaining.discard(pid)
        if remaining:
            time.sleep(0.05)
    for pid in remaining:
        try:
            if not _pid_verified(verify, pid):
                continue
            os.kill(pid, sigkill)
        except (OSError, ValueError, KeyError):
            continue
