import hashlib
import json
import sqlite3
import unittest
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from weekly_usage import DAY, collect, moscow_day


class QuotaHistoryTest(unittest.TestCase):
    def test_longer_window_recovers_samples_before_cached_offset(self):
        today = moscow_day(1_800_000_000)
        first = today - 27 * DAY
        account = hashlib.sha256(b"openai:chatgpt:demo").hexdigest()
        sid = "00000000-0000-0000-0000-000000000001"

        with TemporaryDirectory() as tmp, closing(sqlite3.connect(":memory:")) as native, \
                closing(sqlite3.connect(":memory:")) as cache:
            home = Path(tmp)
            path = home / "sessions" / (sid + ".jsonl")
            path.parent.mkdir()
            with path.open("w") as stream:
                for n in (1, 2):
                    stamp = datetime.fromtimestamp(first + n * 60, timezone.utc)
                    print(json.dumps({
                        "timestamp": stamp.isoformat(), "type": "event_msg",
                        "payload": {
                            "type": "token_count",
                            "info": {"total_token_usage": {"total_tokens": n},
                                     "last_token_usage": {"output_tokens": 1}},
                            "rate_limits": {"secondary": {
                                "window_minutes": 10080, "used_percent": n, "resets_at": first + DAY,
                            }},
                        },
                    }), file=stream)
            native.executescript("""
                CREATE TABLE threads (id, rollout_path, created_at_ms, created_at,
                                      creator_user_id, creator_account_id, updated_at);
                CREATE TABLE thread_spawn_edges (child_thread_id, parent_thread_id);
            """)
            native.execute("INSERT INTO threads VALUES (?, ?, NULL, ?, 'user', 'demo', ?)",
                           (sid, str(path), first, today))

            def read(days):
                with cache:
                    return collect(native, cache, home, account, {sid}, today - (days - 1) * DAY, today, days)

            self.assertEqual(read(14), {})
            self.assertEqual(read(28), {first: 1})
            self.assertEqual(read(28), {first: 1})
