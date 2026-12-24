"""Background jobs. Enqueue with an idempotency key and the same work is never queued twice.
A worker runs due jobs; a failure is retried with exponential backoff until max_attempts, then it
is parked as dead for a person to retry or drop from the admin view. Errors that can't succeed
on retry (bad input, permission) raise Permanent and go straight to dead.

A claimed job holds a lease. If the process dies in the middle, the lease runs out and the next
worker takes the job over, so a job runs at least once and every handler has to be idempotent."""
import json
import logging
import traceback

log = logging.getLogger("jobs")


class Permanent(Exception):
    """Retrying won't help."""


class Jobs:
    def __init__(self, store, audit=None, base_delay=30.0, lease=600.0):
        self.s, self.audit, self.base_delay, self.lease, self.handlers = store, audit, base_delay, lease, {}

    def handler(self, kind):
        def wrap(fn):
            self.handlers[kind] = fn
            return fn
        return wrap

    def enqueue(self, kind, payload, key=None, max_attempts=4, delay=0.0):
        with self.s.tx():
            now = self.s.clock()
            if key:
                row = self.s.x("SELECT id, status FROM jobs WHERE idempotency_key=?", (key,)).fetchone()
                if row:
                    return {"id": row["id"], "status": row["status"], "duplicate": True}
            cur = self.s.x("INSERT INTO jobs (kind, payload, idempotency_key, status, max_attempts, run_after, created_at) VALUES (?,?,?,?,?,?,?)",
                           (kind, json.dumps(payload), key, "queued", max_attempts, now + delay, now))
            return {"id": cur.lastrowid, "status": "queued", "duplicate": False}

    def get(self, job_id):
        r = self.s.x("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
        return None if r is None else self._row(r)

    def _row(self, r):
        d = dict(r)
        d["payload"] = json.loads(d["payload"])
        d["result"] = json.loads(d["result"]) if d["result"] else None
        return d

    def list(self, status=None, limit=200):
        q, a = "SELECT * FROM jobs", []
        if status:
            q, a = q + " WHERE status=?", [status]
        return [self._row(r) for r in self.s.rows(q + " ORDER BY id DESC LIMIT ?", a + [limit])]

    def counts(self):
        return {r[0]: r[1] for r in self.s.rows("SELECT status, COUNT(*) FROM jobs GROUP BY status")}

    def _claim(self):
        with self.s.tx():
            now = self.s.clock()
            for r in self.s.rows("SELECT id, attempts, max_attempts FROM jobs WHERE status='running' AND COALESCE(lease_until, 0)<=?", (now,)):
                spent = r["attempts"] >= r["max_attempts"]
                self.s.x("UPDATE jobs SET status=?, last_error=?, run_after=? WHERE id=?",
                         ("dead" if spent else "retry", "the worker stopped in the middle of the job", now, r["id"]))
                log.warning("job lease expired", extra={"ctx": {"job": r["id"], "status": "dead" if spent else "retry"}})
            r = self.s.x("SELECT * FROM jobs WHERE status IN ('queued','retry') AND run_after<=? ORDER BY run_after, id LIMIT 1", (now,)).fetchone()
            if not r:
                return None
            self.s.x("UPDATE jobs SET status='running', attempts=attempts+1, lease_until=? WHERE id=?", (now + self.lease, r["id"]))
        job = self._row(r)
        job["attempts"] += 1
        return job

    def run_due(self, limit=100, stop=None):
        """Run every job that is due now. Returns what happened, for logs and tests."""
        done = []
        for _ in range(limit):
            if stop is not None and stop.is_set():
                break
            job = self._claim()
            if job is None:
                break
            done.append(self._run(job))
        return done

    def _finish(self, job, sql, args):
        """Only the worker that still holds the claim may write the outcome."""
        return self.s.x(f"UPDATE jobs SET {sql}, lease_until=NULL WHERE id=? AND status='running' AND attempts=?",
                        (*args, job["id"], job["attempts"])).rowcount == 1

    def _run(self, job):
        fn = self.handlers.get(job["kind"])
        try:
            if fn is None:
                raise Permanent(f"no handler for {job['kind']}")
            result = fn(job["payload"], job)
            if not self._finish(job, "status='done', result=?, last_error=NULL, finished_at=?", (json.dumps(result), self.s.clock())):
                log.warning("job finished after its lease", extra={"ctx": {"job": job["id"], "kind": job["kind"]}})
                return {"id": job["id"], "status": "superseded"}
            log.info("job done", extra={"ctx": {"job": job["id"], "kind": job["kind"], "attempt": job["attempts"]}})
            return {"id": job["id"], "status": "done"}
        except Exception as e:  # noqa: BLE001 - every failure is recorded on the job
            permanent = isinstance(e, Permanent) or job["attempts"] >= job["max_attempts"]
            status = "dead" if permanent else "retry"
            delay = self.base_delay * (2 ** (job["attempts"] - 1))
            self._finish(job, "status=?, last_error=?, run_after=?", (status, f"{type(e).__name__}: {e}"[:500], self.s.clock() + delay))
            log.warning("job failed", extra={"ctx": {"job": job["id"], "kind": job["kind"], "attempt": job["attempts"], "status": status, "error": str(e)}})
            if status == "dead" and self.audit:
                self.audit.record("system", "job.dead", f"job:{job['id']}", {"kind": job["kind"], "error": str(e)[:500]})
            if not isinstance(e, (Permanent, ConnectionError, TimeoutError, RuntimeError, ValueError, KeyError)):
                log.debug(traceback.format_exc())
            return {"id": job["id"], "status": status, "error": str(e)}

    def retry(self, job_id, actor="system"):
        return self._manage("UPDATE jobs SET status='queued', run_after=?, attempts=0 WHERE id=? AND status='dead'", job_id, actor, "job.retry")

    def drop(self, job_id, actor="system"):
        return self._manage("UPDATE jobs SET status='dropped', finished_at=? WHERE id=? AND status IN ('dead','queued','retry')", job_id, actor, "job.drop")

    def _manage(self, sql, job_id, actor, action):
        with self.s.tx():
            changed = self.s.x(sql, (self.s.clock(), job_id)).rowcount == 1
            if changed and self.audit:
                self.audit.record(actor, action, f"job:{job_id}")
        return changed
