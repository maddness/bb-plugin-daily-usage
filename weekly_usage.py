"""Estimate BB's share of the local Codex weekly meter from numeric samples."""

import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from collections import Counter
from contextlib import closing
from datetime import datetime
from itertools import groupby
from operator import itemgetter
from pathlib import Path

DAY = 86400
MOSCOW_OFFSET = 3 * 3600
WEEK = 7 * DAY
MAX_GAP = 300
RESET_DRIFT = 90
LINE_CAP = 256 * 1024
SESSION_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def weekly_sample(row, previous_total):
    payload = row["payload"]
    info = payload.get("info") or {}
    total = (info.get("total_token_usage") or {}).get("total_tokens", previous_total)
    last = info.get("last_token_usage") or {}
    weight = 0
    if isinstance(total, int) and total != previous_total:
        weight = max(0, last.get("input_tokens", 0) - last.get("cached_input_tokens", 0))
        weight += max(0, last.get("output_tokens", 0))

    limits = payload.get("rate_limits") or {}
    if limits.get("limit_id") not in (None, "codex"):
        return total, None
    for side in ("primary", "secondary"):
        window = limits.get(side) or {}
        percent, reset = window.get("used_percent"), window.get("resets_at")
        if window.get("window_minutes") == WEEK // 60 and isinstance(reset, int):
            if isinstance(percent, (float, int)) and 0 <= percent <= 100:
                at = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00")).timestamp()
                if reset - WEEK - RESET_DRIFT <= at < reset:
                    return total, (at, reset, percent, weight)
    return total, None


def ingest(cache, sid, principal, path, since, born):
    cursor = cache.execute(
        "SELECT inode, offset, total, principal FROM weekly_sources WHERE sid=?", (sid,)
    ).fetchone()
    with path.open("rb") as rollout:
        stat = os.fstat(rollout.fileno())
        if cursor and cursor[0] == stat.st_ino and cursor[1] <= stat.st_size and cursor[3] == principal:
            offset, total = cursor[1:3]
            if offset == stat.st_size:
                return
        else:
            cache.execute("DELETE FROM weekly_samples WHERE sid=?", (sid,))
            offset, total = 0, None
        rollout.seek(offset)
        samples = []
        while offset < stat.st_size:
            start = offset
            line = rollout.readline(min(LINE_CAP, stat.st_size - offset))
            if not line.endswith(b"\n"):
                # Large tool output rows are skipped without parsing or keeping them.
                while line and not line.endswith(b"\n") and rollout.tell() < stat.st_size:
                    line = rollout.readline(min(LINE_CAP, stat.st_size - rollout.tell()))
                if not line.endswith(b"\n"):
                    break
                offset = rollout.tell()
                continue
            offset = rollout.tell()
            if b'"token_count"' not in line[:320] or b'"event_msg"' not in line[:320]:
                continue
            try:
                row = json.loads(line)
                if row["type"] != "event_msg" or row["payload"]["type"] != "token_count":
                    continue
                total, sample = weekly_sample(row, total)
            except (TypeError, KeyError, ValueError, AttributeError, OverflowError):
                continue
            if sample and sample[0] >= max(since, born):
                samples.append((sid, start, *sample))
        cache.executemany("INSERT OR REPLACE INTO weekly_samples VALUES (?,?,?,?,?,?)", samples)
        cache.execute(
            "INSERT OR REPLACE INTO weekly_sources VALUES (?,?,?,?,?)",
            (sid, stat.st_ino, offset, total, principal),
        )


def moscow_day(at):
    return int((at + MOSCOW_OFFSET) // DAY) * DAY - MOSCOW_OFFSET


def allocate(samples, by_day):
    high = None
    previous_at = None
    pending = Counter()
    for at, batch in groupby(sorted(samples), key=itemgetter(0)):
        rows = list(batch)
        level = max(row[1] for row in rows)
        if high is None or at - previous_at > MAX_GAP:
            # Usage accumulated away from the observed sessions has no attribution.
            high = level if high is None else max(high, level)
            previous_at = at
            pending.clear()
            continue
        previous_at = at
        day = moscow_day(at)
        for _, percent, weight, in_bb in rows:
            if weight and percent >= high:
                pending[day, in_bb] += weight
                if in_bb:
                    by_day.setdefault(day, 0)
        if level > high:
            total = sum(pending.values())
            for (workday, in_bb), weight in pending.items():
                if in_bb:
                    by_day[workday] += (level - high) * weight / total
            high = level
            pending.clear()


def daily_shares(rows, owned):
    windows = []
    for sid, at, reset, percent, weight in rows:
        if not windows or reset - windows[-1][0] > RESET_DRIFT:
            windows.append((reset, []))
        windows[-1][1].append((at, percent, weight, sid in owned))
    by_day = {}
    for _, samples in windows:
        allocate(samples, by_day)
    return by_day


def collect(native, cache, home, account, owned, first, now, days):
    since = first - MAX_GAP
    candidates = []
    for row in native.execute("""
        SELECT id, rollout_path, created_at_ms, created_at, creator_user_id, creator_account_id
        FROM threads WHERE updated_at>=? OR created_at>=?
    """, (since, since)):
        sid, raw, _, _, user, account_id = row
        if user and account_id and raw and SESSION_ID.fullmatch(sid):
            key = hashlib.sha256(("openai:chatgpt:" + account_id).encode()).hexdigest()
            if key == account:
                candidates.append(row)
    users = {row[4] for row in candidates}
    if len(users) != 1:
        return {}
    # A cursor from a shorter window skips samples that were previously pruned.
    principal = hashlib.sha256(f"{account}\0{users.pop()}\0{days}".encode()).hexdigest()
    parents = dict(native.execute("SELECT child_thread_id, parent_thread_id FROM thread_spawn_edges"))
    roots = [(home / name).resolve() for name in ("sessions", "archived_sessions")]

    cache.executescript("""
        CREATE TABLE IF NOT EXISTS weekly_sources (
            sid TEXT PRIMARY KEY, inode INTEGER, offset INTEGER, total INTEGER, principal TEXT
        );
        CREATE TABLE IF NOT EXISTS weekly_samples (
            sid TEXT, offset INTEGER, at REAL, reset INTEGER, pct REAL, weight INTEGER,
            PRIMARY KEY (sid, offset)
        ) WITHOUT ROWID;
    """)
    cache.execute("BEGIN IMMEDIATE")
    available = set()
    for sid, raw, born_ms, born, _, _ in candidates:
        path = Path(raw).resolve()
        if any(path.is_relative_to(root) for root in roots) and path.name.endswith(sid + ".jsonl"):
            try:
                ingest(cache, sid, principal, path, since, born_ms / 1000 if born_ms else born)
                available.add(sid)
            except (FileNotFoundError, PermissionError):
                continue
    cache.execute("DELETE FROM weekly_samples WHERE at<?", (since,))
    # Native child sessions belong to their closest known BB ancestor.
    for sid in available - owned:
        parent = sid
        seen = set()
        while parent in parents and parent not in seen:
            seen.add(parent)
            parent = parents[parent]
            if parent in owned:
                owned.update(seen)
                break

    rows = cache.execute("""
        SELECT sid, at, reset, pct, weight FROM weekly_samples WHERE at>=? AND at<=?
        ORDER BY reset, at
    """, (since, now))
    return daily_shares((row for row in rows if row[0] in available), owned)


def main():
    home, cache_path = map(Path, sys.argv[1:3])
    first = int(sys.argv[3]) // 1000
    inputs = json.load(sys.stdin)
    now = time.time()
    state_uri = (home / "state_5.sqlite").resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(state_uri, uri=True, timeout=3)) as native:
        native.execute("PRAGMA query_only=ON")
        with closing(sqlite3.connect(cache_path, timeout=4)) as cache, cache:
            by_day = collect(native, cache, home, inputs["account"], set(inputs["sessions"]), first, now, inputs["days"])
    print(json.dumps([(day * 1000, percent) for day, percent in by_day.items() if day >= first],
                     separators=(",", ":"), allow_nan=False))


if __name__ == "__main__":
    main()
