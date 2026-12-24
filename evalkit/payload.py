"""What the page loads: the workbench data, the decisions so far, and the service's own records."""
from __future__ import annotations

from typing import Dict, List

from .platform.store import Store
from .service import DEFAULT_SETTINGS, USERS, Service, at, demo_run
from .workspace import Workspace, seed_demo

DEMO_NOW = at(12, 7)


def _clean(r: dict) -> dict:
    return dict({k: v for k, v in r.items() if not k.startswith("_")}, status=r.get("_status"))


def _activity(audit) -> List[dict]:
    return [{k: e[k] for k in ("at", "actor", "action", "target", "detail")} | {"hash": e["hash"][:10]} for e in audit.entries(limit=300)]


def service_view(svc: Service) -> dict:
    jobs = svc.jobs.list(limit=100)
    return {
        "samples": sorted((_clean(s) for s in svc.s.list("samples")), key=lambda s: s["day"])[-14:],
        "alerts": [_clean(a) for a in svc.s.list("alerts")][-10:],
        "updated_cases": svc.case_changes[-10:],
        "alert_below": svc.s.setting("grounding_alert_below"),
        "jobs": [{k: j[k] for k in ("id", "kind", "status", "attempts", "last_error", "created_at", "finished_at")} for j in jobs],
        "integrations": svc.integrations(), "settings": {k: svc.s.setting(k) for k in DEFAULT_SETTINGS}, "chain": svc.audit.verify(),
    }


def _payload(ws: Workspace, svc: Service, user: str, activity: List[dict], now: float) -> Dict:
    return {"bench": {k: v for k, v in ws.b.items() if k != "seed_labels"}, "state": ws.state(), "users": USERS, "me": user, "now": now,
            "service": service_view(svc), "activity": activity}


def live_payload(svc: Service, ws: Workspace, user: str) -> dict:
    return {**_payload(ws, svc, user, _activity(svc.audit), svc.s.clock()), "live": True}


def demo_payload() -> dict:
    """The demo week from the service and a workspace with two decisions waiting, both on a fixed clock."""
    svc = demo_run()
    clock = [float(at(11, 16))]
    ws = Workspace(Store(clock=lambda: clock[0]), USERS)
    seed_demo(ws)
    activity = sorted(_activity(ws.audit) + _activity(svc.audit), key=lambda e: -e["at"])
    return {**_payload(ws, svc, "maya", activity, DEMO_NOW), "live": False}
