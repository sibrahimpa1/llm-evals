"""SQLite store. One schema file, applied in order; the same SQL runs on Postgres with the
types noted in schema comments. Records are JSON documents in typed collections, so each product
keeps its own domain model and still gets history, search by status and a single backup file.

Several statements that belong together go in `with store.tx():`. It takes the write lock up front
(BEGIN IMMEDIATE), so a crash or an exception leaves none of them behind and a second process
can't read a row between the check and the write."""
import contextlib
import json
import os
import sqlite3
import threading
import time

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS records (
        collection TEXT NOT NULL, id TEXT NOT NULL, status TEXT, data TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, created_at REAL NOT NULL, updated_at REAL NOT NULL,
        PRIMARY KEY (collection, id))""",
    "CREATE INDEX IF NOT EXISTS records_status ON records (collection, status)",
    """CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL,
        idempotency_key TEXT UNIQUE, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 4, run_after REAL NOT NULL, last_error TEXT,
        result TEXT, created_at REAL NOT NULL, finished_at REAL)""",
    "CREATE INDEX IF NOT EXISTS jobs_due ON jobs (status, run_after)",
    """CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, actor TEXT NOT NULL, role TEXT,
        action TEXT NOT NULL, target TEXT, detail TEXT, prev_hash TEXT NOT NULL, hash TEXT NOT NULL)""",
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at REAL NOT NULL)",
    "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)",
]
# columns added after the first release: (table, column, definition)
COLUMNS = [("jobs", "lease_until", "REAL")]


class Conflict(Exception):
    """Someone else saved the record first."""


class Store:
    def __init__(self, path=":memory:", clock=time.time):
        self.path, self.clock = path, clock
        if path != ":memory:":
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None, timeout=10)
        self.db.row_factory = sqlite3.Row
        if path != ":memory:":
            self.db.execute("PRAGMA journal_mode=WAL")
        self.lock = threading.RLock()
        self._depth = 0
        self.migrate()

    def migrate(self):
        with self.tx():
            for sql in SCHEMA:
                self.db.execute(sql)
            for table, column, kind in COLUMNS:
                if column not in {r["name"] for r in self.db.execute(f"PRAGMA table_info({table})")}:
                    self.db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {kind}")
            if not self.db.execute("SELECT 1 FROM schema_version").fetchone():
                self.db.execute("INSERT INTO schema_version VALUES (?)", (len(SCHEMA),))

    @contextlib.contextmanager
    def tx(self):
        """All or nothing. A nested tx joins the outer one."""
        with self.lock:
            if self._depth == 0:
                self.db.execute("BEGIN IMMEDIATE")
            self._depth += 1
            try:
                yield self
            except BaseException:
                self._depth -= 1
                if self._depth == 0:
                    self.db.execute("ROLLBACK")
                raise
            self._depth -= 1
            if self._depth == 0:
                self.db.execute("COMMIT")

    def x(self, sql, args=()):
        with self.lock:
            return self.db.execute(sql, args)

    def rows(self, sql, args=()):
        """Fetch inside the lock, so another thread can't move the cursor."""
        with self.lock:
            return self.db.execute(sql, args).fetchall()

    def close(self):
        with self.lock:
            self.db.close()

    # records
    def put(self, collection, id, data, status=None, expect_version=None):
        with self.tx():
            now = self.clock()
            row = self.db.execute("SELECT version FROM records WHERE collection=? AND id=?", (collection, id)).fetchone()
            if expect_version is not None and (row["version"] if row else 0) != expect_version:
                raise Conflict(f"{collection}/{id} changed (version {row['version'] if row else 0}, you had {expect_version})")
            if row is None:
                self.db.execute("INSERT INTO records VALUES (?,?,?,?,1,?,?)", (collection, id, status, json.dumps(data), now, now))
                return 1
            self.db.execute("UPDATE records SET data=?, status=?, version=version+1, updated_at=? WHERE collection=? AND id=?",
                            (json.dumps(data), status, now, collection, id))
            return row["version"] + 1

    def get(self, collection, id):
        row = self.x("SELECT * FROM records WHERE collection=? AND id=?", (collection, id)).fetchone()
        return None if row is None else dict(json.loads(row["data"]), _status=row["status"], _version=row["version"])

    def list(self, collection, status=None, limit=500):
        q, a = "SELECT * FROM records WHERE collection=?", [collection]
        if status:
            q, a = q + " AND status=?", a + [status]
        rows = self.rows(q + " ORDER BY created_at, id LIMIT ?", a + [limit])
        return [dict(json.loads(r["data"]), _status=r["status"], _version=r["version"]) for r in rows]

    def delete(self, collection, id):
        self.x("DELETE FROM records WHERE collection=? AND id=?", (collection, id))

    def counts(self, collection):
        return {r[0] or "none": r[1] for r in self.rows("SELECT status, COUNT(*) FROM records WHERE collection=? GROUP BY status", (collection,))}

    # settings
    def setting(self, key, default=None):
        row = self.x("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return default if row is None else json.loads(row[0])

    def set_setting(self, key, value):
        self.x("INSERT INTO settings VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
               (key, json.dumps(value), self.clock()))
