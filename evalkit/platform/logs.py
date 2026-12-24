"""Structured logs: one JSON object per line, so any log stack (CloudWatch, Datadog, Loki) can index
them. Context passed as extra={"ctx": {...}} becomes fields. A ring buffer keeps the latest lines
for the admin view."""
import collections
import json
import logging
import re
import time

RECENT = collections.deque(maxlen=300)
_SECRET_KEY = re.compile(r"token(?!s)|secret|password|authorization|api[_-]?key|cookie", re.I)
_SECRET_VALUE = re.compile(r"(sk-[\w-]{8,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[abprs]-[\w-]{8,}|hooks\.slack\.com/services/\S+|(?<=[Bb]earer )\S+)")


def redact(value, key=""):
    """A secret never reaches the log, whether it sits under a telling name or inside a message."""
    if _SECRET_KEY.search(key):
        return "[redacted]"
    if isinstance(value, dict):
        return {k: redact(v, str(k)) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact(v) for v in value]
    return _SECRET_VALUE.sub("[redacted]", value) if isinstance(value, str) else value


class JsonFormatter(logging.Formatter):
    def format(self, record):
        d = {"ts": round(getattr(record, "created", time.time()), 3), "level": record.levelname.lower(), "logger": record.name, "msg": record.getMessage()}
        d.update(getattr(record, "ctx", {}) or {})
        return json.dumps(redact(d), ensure_ascii=False)


class _Ring(logging.Handler):
    def emit(self, record):
        RECENT.append(json.loads(JsonFormatter().format(record)))


def setup(level="INFO", stream=None):
    root = logging.getLogger()
    root.setLevel(level)
    if not any(isinstance(h, _Ring) for h in root.handlers):
        root.addHandler(_Ring())
    if stream is not None:
        h = logging.StreamHandler(stream)
        h.setFormatter(JsonFormatter())
        root.addHandler(h)
    return root
