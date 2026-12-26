#!/usr/bin/env python3
import json
import os
import re
import shutil
import stat
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import install as core
import search_sessions_probe as probe

SNAPSHOT_VERSION = 1
SNAPSHOT_TARGETS = ["kcm-search", "index.html.bak-kcs", "index.html", "runtime"]
LOADER_SRC = "/kcm-search/loader.js"


def manifest_version():
    try:
        data = json.loads((HERE / "component.json").read_text(encoding="utf-8"))
        version = data.get("version")
        if isinstance(version, str) and re.fullmatch(r"\d+(?:\.\d+)*", version):
            return version
    except (OSError, ValueError):
        pass
    return ""


def dist_dir_of(root):
    path = Path(root)
    if path.name == "desktop-dist":
        return path
    if sys.platform.startswith("win"):
        return path / "resources" / "desktop-dist"
    return path / "Contents" / "Resources" / "desktop-dist"


def app_candidates(app):
    if app:
        return [Path(app)]
    candidates = []
    configured = os.environ.get("KIMI_CODE_APP_DIR")
    if configured:
        candidates.append(Path(configured))
    home = Path.home()
    if sys.platform.startswith("win"):
        local = os.environ.get("LOCALAPPDATA")
        if local:
            candidates.append(Path(local) / "Programs" / "Kimi Code")
        candidates.append(Path("C:/Program Files/Kimi Code"))
        candidates.append(Path("D:/kimi_code/Kimi Code"))
    else:
        candidates.append(Path("/Applications/Kimi Code.app"))
        candidates.append(home / "Applications" / "Kimi Code.app")
    return candidates


def find_client_app(app):
    for candidate in app_candidates(app):
        dist = dist_dir_of(candidate)
        if (dist / "index.html").is_file():
            return candidate
    return None


def app_and_dist(app):
    root = find_client_app(app)
    if root is None:
        raise RuntimeError("未找到 Kimi Code 客户端")
    return root, dist_dir_of(root)


def status(app):
    root = find_client_app(app)
    if root is None:
        return {"ok": True, "installed": False, "enabled": False, "status": "not-installed"}
    dist = dist_dir_of(root)
    payload = dist / "kcm-search"
    installed = (payload / "loader.js").is_file()
    index = dist / "index.html"
    html = index.read_text(encoding="utf-8") if index.is_file() else ""
    enabled = LOADER_SRC in html
    version = ""
    if installed:
        version_file = payload / "VERSION"
        if version_file.is_file():
            try:
                version = version_file.read_text(encoding="utf-8").strip()
            except OSError:
                version = ""
        if not re.fullmatch(r"\d+(?:\.\d+)*", version):
            version = manifest_version()
    ok = bool(version) if installed else not enabled
    return {
        "ok": ok,
        "installed": installed,
        "enabled": enabled,
        "status": "not-installed" if not installed else ("enabled" if enabled else "disabled"),
        "version": version,
        "app": str(root),
    }


def install_component(app):
    _, dist = app_and_dist(app)
    probe.assert_search_support()
    core.install(dist, quiet=True)
    return status(app)


def disable_component(app):
    _, dist = app_and_dist(app)
    core.remove_hook()
    index = dist / "index.html"
    if index.is_file():
        html = index.read_text(encoding="utf-8")
        stripped = core.strip_search_tags(html)
        if stripped != html:
            core.atomic_write(index, stripped)
    core.stop_services()
    return status(app)


def uninstall_component(app):
    _, dist = app_and_dist(app)
    core.uninstall(dist, quiet=True)
    return {"ok": True, "installed": False, "enabled": False}


def snapshot_targets(dist):
    return {
        "kcm-search": dist / "kcm-search",
        "index.html.bak-kcs": dist / "index.html.bak-kcs",
        "index.html": dist / "index.html",
        "runtime": core.RUNTIME_DIR,
    }


def remove_path(path):
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)


def snapshot(app, directory):
    if not directory:
        raise RuntimeError("缺少 --snapshot 目录")
    _, dist = app_and_dist(app)
    target = Path(directory)
    target.mkdir(parents=True, exist_ok=True)
    meta_file = target / "snapshot.json"
    meta_file.unlink(missing_ok=True)
    targets = {}
    for name, source in snapshot_targets(dist).items():
        destination = target / name
        remove_path(destination)
        exists = source.exists()
        targets[name] = exists
        if not exists:
            continue
        if source.is_dir():
            shutil.copytree(source, destination, symlinks=False)
        else:
            shutil.copy2(source, destination)
    hook_block_text = core.read_hook_block_text()
    config_existed = core.CONFIG_TOML.is_file()
    orig_config = target / "config.toml.orig"
    remove_path(orig_config)
    if config_existed:
        shutil.copy2(core.CONFIG_TOML, orig_config)
    temporary = target / f".snapshot-{os.getpid()}.json"
    temporary.write_text(
        json.dumps({
            "version": SNAPSHOT_VERSION,
            "component": "search",
            "targets": targets,
            "hookBlock": hook_block_text,
            "config_existed": config_existed,
        }, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    os.replace(temporary, meta_file)


def read_snapshot(directory):
    if not directory:
        raise RuntimeError("缺少 --snapshot 目录")
    target = Path(directory)
    meta_file = target / "snapshot.json"
    if not meta_file.is_file():
        raise RuntimeError(f"无效快照：缺少 snapshot.json（{directory}），拒绝改动当前文件")
    try:
        meta = json.loads(meta_file.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise RuntimeError(f"无效快照：snapshot.json 损坏（{error}）") from error
    if meta.get("version") != SNAPSHOT_VERSION or meta.get("component") != "search" or not isinstance(meta.get("targets"), dict):
        raise RuntimeError("无效快照：不是搜索组件的有效快照")
    targets = meta["targets"]
    for name in SNAPSHOT_TARGETS:
        if not isinstance(targets.get(name), bool):
            raise RuntimeError(f"无效快照：缺少目标 {name} 的存在性记录")
        if targets[name] and not (target / name).exists():
            raise RuntimeError(f"无效快照：备份目标 {name} 缺失")
    return meta


def restore_path(source, destination, existed):
    if not existed:
        remove_path(destination)
        return
    staged = destination.with_name(f".{destination.name}.restore-{os.getpid()}")
    remove_path(staged)
    try:
        if source.is_dir():
            shutil.copytree(source, staged, symlinks=False)
        else:
            shutil.copy2(source, staged)
        remove_path(destination)
        os.replace(staged, destination)
    finally:
        remove_path(staged)


def restore_config_bytes(orig_config):
    target = core.CONFIG_TOML
    target.parent.mkdir(parents=True, exist_ok=True)
    mode = stat.S_IMODE(orig_config.stat().st_mode)
    temporary = target.with_name(f".{target.name}.restore-{os.getpid()}")
    try:
        with open(temporary, "wb") as handle:
            handle.write(orig_config.read_bytes())
            handle.flush()
        os.chmod(temporary, mode)
        os.replace(temporary, target)
    finally:
        if temporary.exists():
            temporary.unlink()


def restore_hook(app, meta, snap):
    if "hookBlock" not in meta and "config_existed" not in meta:
        current = status(app)
        if current.get("installed") and current.get("enabled"):
            core.ensure_hook()
        else:
            core.remove_hook()
        return
    hook_block_text = meta.get("hookBlock")
    config_existed = bool(meta.get("config_existed", True))
    orig_config = snap / "config.toml.orig"
    if isinstance(hook_block_text, str) and hook_block_text.strip():
        target = core.CONFIG_TOML
        try:
            core.remove_hook()
            newline = "\n"
            existing = ""
            mode = 0o600
            if target.is_file():
                with open(target, "r", encoding="utf-8", newline="") as handle:
                    existing = handle.read()
                newline = "\r\n" if "\r\n" in existing else "\n"
                mode = stat.S_IMODE(target.stat().st_mode)
            block = hook_block_text.replace("\r\n", "\n").replace("\n", newline)
            if existing.strip():
                next_content = existing.rstrip("\r\n") + newline + newline + block + newline
            else:
                next_content = block + newline
            core.check_hooks_compatible(next_content)
            core._assert_toml_parses(next_content)
        except Exception:
            if config_existed and orig_config.is_file():
                restore_config_bytes(orig_config)
                return
            raise
        core.atomic_write(target, next_content, mode=mode)
    elif config_existed:
        if not orig_config.is_file():
            raise RuntimeError("无效快照：缺少 config.toml.orig 备份，拒绝覆盖当前 config.toml")
        restore_config_bytes(orig_config)
    else:
        core.remove_hook()
        if core.CONFIG_TOML.is_file() and not core.CONFIG_TOML.read_bytes().strip():
            remove_path(core.CONFIG_TOML)


def restore(app, directory):
    meta = read_snapshot(directory)
    _, dist = app_and_dist(app)
    errors = []
    try:
        core.stop_services()
    except Exception as error:
        errors.append(f"停止搜索服务失败：{error}")
    snap = Path(directory)
    destinations = snapshot_targets(dist)
    for name in SNAPSHOT_TARGETS:
        try:
            restore_path(snap / name, destinations[name], meta["targets"][name])
        except Exception as error:
            errors.append(f"恢复 {name} 失败：{error}")
    try:
        restore_hook(app, meta, snap)
    except Exception as error:
        errors.append(f"恢复 config.toml 钩子失败：{error}")
    try:
        current = status(app)
        if current.get("installed") and current.get("enabled"):
            core.ensure_service()
    except Exception as error:
        errors.append(f"恢复搜索服务失败：{error}")
    if errors:
        raise RuntimeError("搜索快照恢复未完全成功：" + "；".join(errors))
    return status(app)


def option_value(args, name):
    if name in args:
        index = args.index(name)
        return args[index + 1] if index + 1 < len(args) else ""
    prefix = name + "="
    for arg in args:
        if arg.startswith(prefix):
            return arg[len(prefix):]
    return ""


def main():
    args = sys.argv[1:]
    action = args[0] if args else "status"
    app = option_value(args, "--app")
    snapshot_dir = option_value(args, "--snapshot")
    if action == "status":
        result = status(app)
    elif action in ("install", "repair"):
        result = install_component(app)
    elif action == "enable":
        _, dist = app_and_dist(app)
        if not (dist / "kcm-search" / "loader.js").is_file():
            raise RuntimeError("全文搜索组件尚未安装")
        result = install_component(app)
    elif action == "disable":
        result = disable_component(app)
    elif action == "uninstall":
        result = uninstall_component(app)
    elif action == "snapshot":
        snapshot(app, snapshot_dir)
        result = {"ok": True}
    elif action == "restore":
        result = restore(app, snapshot_dir)
    else:
        raise RuntimeError(f"未知搜索动作：{action}")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"FAIL  {error}", file=sys.stderr)
        sys.exit(1)
