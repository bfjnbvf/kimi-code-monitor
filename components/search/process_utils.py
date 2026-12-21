import csv
import os
import subprocess


def run_process(args):
    return subprocess.run(
        args,
        capture_output=True,
        text=True,
        timeout=3,
        check=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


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
