"""The background worker: one thread that runs due jobs and queues the morning check once a day.
stop() lets the job in hand finish; one that is cut off anyway is picked up again when its lease ends."""
from __future__ import annotations

import logging
import threading
import time

log = logging.getLogger("worker")


class Worker:
    def __init__(self, svc, interval: float = 1.0):
        self.svc, self.interval = svc, interval
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._loop, name="plumbline-worker", daemon=True)
        self.last_tick = 0.0

    def start(self) -> "Worker":
        self._thread.start()
        return self

    def alive(self) -> bool:
        return self._thread.is_alive()

    def stop(self, timeout: float = 20.0) -> bool:
        self._stop.set()
        self._thread.join(timeout)
        return not self._thread.is_alive()

    def tick(self) -> list:
        self.svc.schedule()
        self.last_tick = time.time()
        return self.svc.jobs.run_due(stop=self._stop)

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.tick()
            except Exception as e:  # noqa: BLE001 - a bad tick must not end the worker
                log.error("worker tick failed", extra={"ctx": {"error": f"{type(e).__name__}: {e}"}})
            self._stop.wait(self.interval)
