#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from datetime import datetime
from functools import lru_cache
from pathlib import Path

KIMI_HOME = Path(os.environ.get("KIMI_CODE_HOME", Path.home() / ".kimi-code"))
DEFAULT_INDEX = KIMI_HOME / "kcm/search/data/sessions.sqlite3"
INDEX_FORMAT_VERSION = 2


def assert_search_support():
    if sys.version_info < (3, 9):
        raise RuntimeError("全文搜索需要 Python 3.9 或更高版本")
    try:
        with sqlite3.connect(":memory:") as db:
            db.execute("CREATE VIRTUAL TABLE search_support USING fts5(text, tokenize='trigram')")
    except sqlite3.Error as error:
        raise RuntimeError("全文搜索需要 Python SQLite 支持 FTS5 trigram；请更换完整 Python 运行时") from error


def normalize_ts(value):
    if isinstance(value, (int, float)):
        return value / 1000 if value > 1_000_000_000_000 else float(value)
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def content_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            item["text"] for item in content
            if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str)
        )
    return ""


HIDDEN_BLOCK_RE = re.compile(
    r"<(?:system-reminder|skill-loaded)\b[^>]*>.*?</(?:system-reminder|skill-loaded)>",
    re.DOTALL | re.IGNORECASE,
)
SKILL_LOADED_PREFIX_RE = re.compile(r"Skill tool loaded instructions for this request\. Follow them\.\s*", re.IGNORECASE)


def visible_text(value):
    return SKILL_LOADED_PREFIX_RE.sub("", HIDDEN_BLOCK_RE.sub("", value)).strip()


def iter_wire_files(sessions_root, limit=None):
    root = sessions_root.resolve()
    files = []
    for workspace in root.iterdir():
        if not workspace.is_dir() or workspace.is_symlink():
            continue
        for session in workspace.iterdir():
            if not session.is_dir() or session.is_symlink() or not session.name.startswith("session_"):
                continue
            agents = session / "agents"
            if not agents.is_dir():
                continue
            for agent in agents.iterdir():
                wire = agent / "wire.jsonl"
                if not wire.is_file() or wire.is_symlink():
                    continue
                real = wire.resolve()
                if root not in real.parents:
                    continue
                stat = real.stat()
                files.append((stat.st_mtime, str(real), session.name, agent.name))
    files.sort(key=lambda item: item[0], reverse=True)
    return files[:limit] if limit else files


def read_state(session_dir):
    state_file = session_dir / "state.json"
    if not state_file.is_file():
        return {}
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def file_fingerprint(wire_path, size):
    digest = hashlib.sha256()
    with open(wire_path, "rb") as handle:
        digest.update(handle.read(min(size, 65536)))
        if size > 65536:
            handle.seek(size - 65536)
            digest.update(handle.read(65536))
    return digest.hexdigest()


def iter_new_lines(wire_path, offset, start_line):
    with open(wire_path, "rb") as handle:
        handle.seek(offset)
        line_no = start_line
        while True:
            raw = handle.readline()
            if not raw or not raw.endswith(b"\n"):
                return
            yield line_no, handle.tell(), raw.decode("utf-8", errors="replace")
            line_no += 1


def extract_records(lines):
    seen = set()
    for line_no, _, line in lines:
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        event_type = obj.get("type")
        ts = normalize_ts(obj.get("time"))
        records = []
        if event_type == "turn.prompt":
            prompt_id = obj.get("promptId") or f"line-{line_no}"
            records.append((f"prompt:{prompt_id}", "user", ts, content_text(obj.get("input")), event_type, line_no))
        elif event_type == "context.append_message":
            message = obj.get("message")
            if isinstance(message, dict):
                role = message.get("role")
                if role in ("user", "assistant"):
                    message_id = message.get("id") or f"line-{line_no}"
                    prefix = "prompt" if role == "user" else "message"
                    records.append((f"{prefix}:{message_id}", role, ts, content_text(message.get("content")), event_type, line_no))
        elif event_type == "context.append_loop_event":
            event = obj.get("event")
            if isinstance(event, dict) and event.get("type") == "content.part":
                part = event.get("part")
                if isinstance(part, dict) and part.get("type") == "text":
                    part_id = event.get("uuid") or f"line-{line_no}"
                    records.append((f"part:{part_id}", "assistant", ts, part.get("text"), "content.part.text", line_no))
        for key, role, record_ts, text, source, source_line in records:
            cleaned = visible_text(text) if isinstance(text, str) else ""
            if not cleaned or key in seen:
                continue
            seen.add(key)
            yield key, role, record_ts, cleaned, source, source_line


def ensure_column(db, table, column, definition):
    columns = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
    if column not in columns:
        db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def open_db(index_path):
    index_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    index_path.parent.chmod(0o700)
    db = sqlite3.connect(index_path)
    db.create_function("match_query", 2, matches_query)
    index_path.chmod(0o600)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=NORMAL")
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS files (
            path TEXT PRIMARY KEY,
            mtime REAL NOT NULL,
            size INTEGER NOT NULL,
            session_id TEXT NOT NULL,
            agent TEXT NOT NULL,
            indexed_at REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            workspace TEXT,
            title TEXT,
            cwd TEXT,
            updated_at REAL,
            archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY,
            session_id TEXT NOT NULL,
            agent TEXT NOT NULL,
            role TEXT NOT NULL,
            ts REAL,
            text TEXT NOT NULL,
            event_type TEXT NOT NULL,
            line_no INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, agent);
        CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, tokenize='trigram');
        """
    )
    ensure_column(db, "files", "offset", "INTEGER NOT NULL DEFAULT 0")
    ensure_column(db, "files", "line_count", "INTEGER NOT NULL DEFAULT 0")
    ensure_column(db, "files", "fingerprint", "TEXT NOT NULL DEFAULT ''")
    ensure_column(db, "sessions", "state_mtime", "REAL")
    ensure_column(db, "sessions", "state_size", "INTEGER")
    ensure_column(db, "messages", "message_key", "TEXT")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_key ON messages(session_id, agent, message_key)")
    format_version = db.execute("PRAGMA user_version").fetchone()[0]
    if format_version < INDEX_FORMAT_VERSION:
        db.execute("DELETE FROM messages_fts")
        db.execute("DELETE FROM messages")
        db.execute("DELETE FROM files")
        db.execute(f"PRAGMA user_version = {INDEX_FORMAT_VERSION}")
    db.commit()
    for suffix in ("", "-wal", "-shm"):
        candidate = Path(str(index_path) + suffix)
        if candidate.exists():
            candidate.chmod(0o600)
    return db


def delete_agent_messages(db, session_id, agent):
    db.execute("DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_id = ? AND agent = ?)", (session_id, agent))
    db.execute("DELETE FROM messages WHERE session_id = ? AND agent = ?", (session_id, agent))


def upsert_session(db, wire_path, session_id):
    path = Path(wire_path)
    session_dir = path.parents[2]
    state_file = session_dir / "state.json"
    try:
        stat = state_file.stat()
        state_mtime, state_size = stat.st_mtime, stat.st_size
    except FileNotFoundError:
        state_mtime = state_size = None
    previous = db.execute(
        "SELECT state_mtime, state_size FROM sessions WHERE id = ?", (session_id,)
    ).fetchone()
    if previous and previous[0] == state_mtime and previous[1] == state_size:
        return
    state = read_state(session_dir)
    cwd = state.get("cwd") or ""
    if not isinstance(cwd, str):
        cwd = ""
    title = state.get("title")
    if not isinstance(title, str) or not title:
        title = "未命名会话"
    workspace_label = Path(cwd).name if cwd else path.parents[3].name
    db.execute(
        "INSERT OR REPLACE INTO sessions(id, workspace, title, cwd, updated_at, archived, state_mtime, state_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            session_id,
            workspace_label,
            title,
            cwd,
            normalize_ts(state.get("updatedAt")),
            1 if state.get("archived") else 0,
            state_mtime,
            state_size,
        ),
    )


def index_files(db, sessions_root, limit, progress=False):
    started = time.monotonic()
    if not Path(sessions_root).is_dir():
        return {
            "selected_files": 0,
            "full_reindexed_files": 0,
            "appended_files": 0,
            "skipped_files": 0,
            "deleted_files": 0,
            "failed_files": 0,
            "new_records": 0,
            "selected_source_bytes": 0,
            "elapsed_seconds": round(time.monotonic() - started, 3),
        }
    files = iter_wire_files(sessions_root, limit)
    indexed = appended = skipped = failed = records_count = deleted_files = 0
    source_bytes = 0
    metadata_checked = set()
    for _, wire_path, session_id, agent in files:
        try:
            path = Path(wire_path)
            stat = path.stat()
            source_bytes += stat.st_size
            previous = db.execute(
                "SELECT mtime, size, offset, line_count, fingerprint FROM files WHERE path = ?", (wire_path,)
            ).fetchone()
            if session_id not in metadata_checked:
                upsert_session(db, wire_path, session_id)
                metadata_checked.add(session_id)
            if previous and previous[2] > 0 and previous[0] == stat.st_mtime and previous[1] == stat.st_size:
                skipped += 1
                continue

            can_append = bool(
                previous
                and 0 < previous[2] <= previous[1]
                and stat.st_size > previous[1]
                and previous[4]
                and file_fingerprint(wire_path, previous[1]) == previous[4]
            )
            if can_append:
                offset, start_line = previous[2], previous[3] + 1
            else:
                offset, start_line = 0, 1
                delete_agent_messages(db, session_id, agent)

            new_records = 0
            new_offset = offset
            new_line_count = start_line - 1
            for line_no, new_offset, line in iter_new_lines(wire_path, offset, start_line):
                new_line_count = line_no
                for key, role, ts, text, event_type, record_line in extract_records([(line_no, new_offset, line)]):
                    cursor = db.execute(
                        "INSERT OR IGNORE INTO messages(session_id, agent, role, ts, text, event_type, line_no, message_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                        (session_id, agent, role, ts, text, event_type, record_line, key),
                    )
                    if cursor.rowcount == 1:
                        db.execute("INSERT INTO messages_fts(rowid, text) VALUES (?, ?)", (cursor.lastrowid, text))
                        new_records += 1
            db.execute(
                "INSERT OR REPLACE INTO files(path, mtime, size, session_id, agent, indexed_at, offset, line_count, fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (wire_path, stat.st_mtime, stat.st_size, session_id, agent, time.time(), new_offset, new_line_count, file_fingerprint(wire_path, stat.st_size)),
            )
            db.commit()
            records_count += new_records
            if can_append:
                appended += 1
            else:
                indexed += 1
            if progress and (indexed + appended + skipped + failed) % 100 == 0:
                print(f"PROGRESS files={indexed + appended + skipped + failed}/{len(files)}", file=sys.stderr)
        except (OSError, sqlite3.Error, ValueError, TypeError, AttributeError) as error:
            db.rollback()
            failed += 1
            print(f"SKIP {wire_path}: {error}", file=sys.stderr)

    if limit is None:
        current_paths = {item[1] for item in files}
        stale = db.execute("SELECT path, session_id, agent FROM files").fetchall()
        for stale_path, stale_session, stale_agent in stale:
            if stale_path not in current_paths:
                delete_agent_messages(db, stale_session, stale_agent)
                db.execute("DELETE FROM files WHERE path = ?", (stale_path,))
                deleted_files += 1
        db.execute("DELETE FROM sessions WHERE id NOT IN (SELECT DISTINCT session_id FROM files)")
        db.commit()
    db.commit()
    for suffix in ("-wal", "-shm"):
        candidate = Path(str(db.execute("PRAGMA database_list").fetchone()[2]) + suffix)
        if candidate.exists():
            candidate.chmod(0o600)

    return {
        "selected_files": len(files),
        "full_reindexed_files": indexed,
        "appended_files": appended,
        "skipped_files": skipped,
        "deleted_files": deleted_files,
        "failed_files": failed,
        "new_records": records_count,
        "selected_source_bytes": source_bytes,
        "elapsed_seconds": round(time.monotonic() - started, 3),
    }


def like_pattern(value):
    escaped = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def build_term_pattern(term):
    escaped = re.escape(term)
    if re.search(r"[A-Za-z]", term):
        return re.compile(rf"(?<![A-Za-z0-9_]){escaped}(?![A-Za-z0-9_])", re.IGNORECASE)
    return re.compile(escaped, re.IGNORECASE)


@lru_cache(maxsize=256)
def query_patterns(query):
    return tuple(build_term_pattern(term) for term in query.split() if term)


def matches_query(value, query):
    if not isinstance(value, str) or not value:
        return 0
    patterns = query_patterns(query or "")
    if not patterns:
        return 0
    return 1 if all(pattern.search(value) for pattern in patterns) else 0


def match_snippet(text, query):
    cleaned = re.sub(r"\s+", " ", text).strip()
    if not cleaned:
        return ""
    patterns = query_patterns(query)
    positions = sorted({match.start() for pattern in patterns for match in pattern.finditer(cleaned)})
    if not positions:
        return cleaned[:160] + ("…" if len(cleaned) > 160 else "")
    if len(positions) > 512:
        sample_size = 512
        last_index = len(positions) - 1
        sampled = {positions[i * last_index // (sample_size - 1)] for i in range(sample_size)}
        for pattern in patterns:
            first = pattern.search(cleaned)
            if first:
                sampled.add(first.start())
        positions = sorted(sampled)
    window_len = 160
    best_score = None
    best_window = (0, min(len(cleaned), window_len))
    for anchor in positions:
        start = max(0, anchor - 16)
        end = min(len(cleaned), start + window_len)
        window = cleaned[start:end]
        included = sum(1 for pattern in patterns if pattern.search(window))
        score = (included, -anchor)
        if best_score is None or score > best_score:
            best_score = score
            best_window = (start, end)
    start, end = best_window
    return ("…" if start > 0 else "") + cleaned[start:end] + ("…" if end < len(cleaned) else "")


def clean_query(query):
    text = str(query or "").replace("\x00", "")
    return "".join(ch for ch in text if ch in "\t\n\r " or ord(ch) >= 32)


def fts_query(query):
    query = clean_query(query)
    terms = [term for term in query.split() if term]
    long_terms = []
    short_terms = []
    seen_long = set()
    seen_short = set()
    for term in terms:
        if len(term) >= 3:
            if term not in seen_long:
                seen_long.add(term)
                long_terms.append(term)
        elif term not in seen_short:
            seen_short.add(term)
            short_terms.append(term)
    clauses = []
    params = []
    for term in short_terms[:32]:
        clauses.append("m.text LIKE ? ESCAPE '\\'")
        params.append(like_pattern(term))
    if long_terms:
        match = " AND ".join('"' + term.replace('"', '""') + '"' for term in long_terms)
        clauses.append("messages_fts MATCH ?")
        params.append(match)
    return " AND ".join(clauses), params


def search_filters(days, status, workspace, from_ts, to_ts, time_column):
    clauses = []
    params = []
    if from_ts is not None:
        clauses.append(f"{time_column} >= ?")
        params.append(from_ts)
    elif days is not None:
        clauses.append(f"{time_column} >= ?")
        params.append(time.time() - days * 86400)
    if to_ts is not None:
        clauses.append(f"{time_column} < ?")
        params.append(to_ts)
    if status == "open":
        clauses.append("s.archived = 0")
    elif status == "done":
        clauses.append("s.archived = 1")
    if workspace:
        pattern = like_pattern(workspace)
        clauses.append("(s.workspace LIKE ? ESCAPE '\\' OR s.cwd LIKE ? ESCAPE '\\')")
        params.extend([pattern, pattern])
    return clauses, params


def title_search(db, query, limit, days, status, workspace, from_ts, to_ts):
    clauses, params = search_filters(days, status, workspace, from_ts, to_ts, "s.updated_at")
    clauses.append("match_query(s.title, ?)")
    params.append(query)
    limit_sql = "LIMIT ?" if limit is not None else ""
    rows = db.execute(f"""
        SELECT s.id, s.title, s.workspace, 'title', s.updated_at, s.archived, s.title
        FROM sessions s
        WHERE {' AND '.join(clauses)}
        ORDER BY s.updated_at DESC, s.id
        {limit_sql}
    """, params + ([limit] if limit is not None else [])).fetchall()
    return [(row, 1) for row in rows]


def short_content_search(db, query, where, params, pattern, limit):
    limit_sql = "LIMIT ?" if limit is not None else ""
    rows = db.execute(f"""
        WITH grouped AS (
            SELECT m.id AS message_id, m.session_id, s.title, s.workspace, m.role,
                   MAX(m.ts) AS ts, s.archived,
                   CASE WHEN s.title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END AS title_rank,
                   MIN(CASE WHEN m.text LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END) AS phrase_rank,
                   MIN(rank) AS fts_rank,
                   COUNT(*) AS match_count
            FROM messages_fts
            JOIN messages m ON m.id = messages_fts.rowid
            JOIN sessions s ON s.id = m.session_id
            WHERE {where}
            GROUP BY m.session_id
        )
        SELECT grouped.session_id, grouped.title, grouped.workspace, grouped.role, grouped.ts, grouped.archived,
               m.text AS source_text, grouped.match_count
        FROM grouped
        JOIN messages m ON m.id = grouped.message_id
        ORDER BY title_rank, phrase_rank, fts_rank, grouped.ts DESC, grouped.session_id
        {limit_sql}
    """, [pattern, pattern] + params + ([limit] if limit is not None else [])).fetchall()
    return [(row[:6] + (match_snippet(row[6], query),), row[7]) for row in rows]


def content_search(db, query, limit, days, status, workspace, from_ts, to_ts, role="all"):
    clauses, params = search_filters(days, status, workspace, from_ts, to_ts, "m.ts")
    if role in ("user", "assistant"):
        clauses.append("m.role = ?")
        params.append(role)
    clause, query_params = fts_query(query)
    if clause:
        clauses.append(clause)
        params.extend(query_params)
    clauses.append("match_query(m.text, ?)")
    params.append(query)
    pattern = like_pattern(query)
    where = " AND ".join(clauses) if clauses else "1 = 1"
    if all(len(term) < 3 for term in query.split()):
        return short_content_search(db, query, where, params, pattern, limit)
    limit_sql = "LIMIT ?" if limit is not None else ""
    sql = f"""
        WITH matched AS (
            SELECT m.id AS message_id, m.session_id, s.title, s.workspace, m.role, m.ts, m.text AS source_text, s.archived,
                   CASE WHEN s.title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END AS title_rank,
                   CASE WHEN m.text LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END AS phrase_rank,
                   rank AS fts_rank,
                   COUNT(*) OVER (PARTITION BY m.session_id) AS match_count,
                   ROW_NUMBER() OVER (
                       PARTITION BY m.session_id
                       ORDER BY
                           CASE WHEN s.title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
                           CASE WHEN m.text LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
                           rank, m.ts DESC
                   ) AS row_number
            FROM messages_fts
            JOIN messages m ON m.id = messages_fts.rowid
            JOIN sessions s ON s.id = m.session_id
            WHERE {where}
        )
        SELECT session_id, title, workspace, role, ts, archived,
               source_text, match_count
        FROM matched
        WHERE row_number = 1
        ORDER BY title_rank, phrase_rank, fts_rank, ts DESC, session_id
        {limit_sql}
    """
    params = [pattern, pattern, pattern, pattern] + params + ([limit] if limit is not None else [])
    rows = db.execute(sql, params).fetchall()
    return [(row[:6] + (match_snippet(row[6], query),), row[7]) for row in rows]


def search_page(db, query, limit, days, status, workspace, scope="all", from_ts=None, to_ts=None, offset=0, role="all"):
    query = clean_query(query).strip()
    limit = max(1, int(limit))
    offset = max(0, int(offset))
    if role not in ("all", "user", "assistant"):
        raise ValueError("消息角色无效")
    if not query:
        return [], 0
    titles = []
    if role == "all" and scope in ("all", "title"):
        titles = title_search(db, query, None, days, status, workspace, from_ts, to_ts)
    if scope == "title":
        total = len(titles)
        return titles[offset:offset + limit], total
    contents = content_search(db, query, None, days, status, workspace, from_ts, to_ts, role)
    if scope == "content":
        total = len(contents)
        return contents[offset:offset + limit], total
    content_by_session = {row[0]: (row, count) for row, count in contents}
    title_ids = {row[0] for row, _ in titles}
    merged = [
        (row, content_by_session.get(row[0], (None, 0))[1] + 1)
        for row, _ in titles
    ]
    merged.extend((row, count) for row, count in contents if row[0] not in title_ids)
    total = len(merged)
    return merged[offset:offset + limit], total


def search(db, query, limit, days, status, workspace, scope="all", from_ts=None, to_ts=None, role="all"):
    rows, _ = search_page(db, query, limit, days, status, workspace, scope, from_ts, to_ts, 0, role)
    return rows


def stats(db, index_path):
    files, sessions, messages = db.execute(
        "SELECT (SELECT COUNT(*) FROM files), (SELECT COUNT(*) FROM sessions), (SELECT COUNT(*) FROM messages)"
    ).fetchone()
    source_bytes = db.execute("SELECT COALESCE(SUM(size), 0) FROM files").fetchone()[0]
    last_indexed_at = db.execute("SELECT MAX(indexed_at) FROM files").fetchone()[0]
    index_bytes = sum(
        candidate.stat().st_size
        for candidate in (Path(str(index_path) + suffix) for suffix in ("", "-wal", "-shm"))
        if candidate.exists()
    )
    return {
        "indexed_files": files,
        "sessions": sessions,
        "messages": messages,
        "source_bytes": source_bytes,
        "index_bytes": index_bytes,
        "last_indexed_at": last_indexed_at,
    }


def format_ts(ts):
    if ts is None:
        return "unknown-time"
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")


def main():
    parser = argparse.ArgumentParser(description="Read-only Kimi Code session full-text search prototype")
    parser.add_argument("--sessions", type=Path, default=Path.home() / ".kimi-code/sessions")
    parser.add_argument("--index", type=Path, default=DEFAULT_INDEX)
    sub = parser.add_subparsers(dest="command", required=True)

    index_parser = sub.add_parser("index")
    index_parser.add_argument("--limit-files", type=int)
    index_parser.add_argument("--progress", action="store_true")

    search_parser = sub.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--limit", type=int, default=5)
    search_parser.add_argument("--days", type=float)
    search_parser.add_argument("--status", choices=["open", "done", "all"], default="all")
    search_parser.add_argument("--workspace")

    sub.add_parser("stats")
    args = parser.parse_args()

    if args.command == "index":
        db = open_db(args.index)
        try:
            print(json.dumps(index_files(db, args.sessions, args.limit_files, args.progress), ensure_ascii=False, indent=2))
        finally:
            db.close()
        return

    if not args.index.exists():
        raise SystemExit(f"Index not found: {args.index}")
    db = open_db(args.index)
    try:
        if args.command == "stats":
            print(json.dumps(stats(db, args.index), ensure_ascii=False, indent=2))
        else:
            for (session_id, title, workspace, role, ts, _archived, snippet), count in search(db, args.query, args.limit, args.days, args.status, args.workspace):
                print(json.dumps({
                    "session_id": session_id,
                    "title": title,
                    "workspace": workspace,
                    "role": role,
                    "time": format_ts(ts),
                    "snippet": snippet,
                    "other_matches_in_session": count - 1,
                    "resume_command": f"kimi --session {session_id}",
                }, ensure_ascii=False))
    finally:
        db.close()


if __name__ == "__main__":
    main()
