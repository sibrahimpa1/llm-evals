"""The service API (FastAPI). X-User stands in for your SSO.

    pip install -e ".[service]"
    PLUMBLINE_SERVICE=1 PLUMBLINE_DB=var/service.db uvicorn evalkit.api:app --port 8000

    POST /api/webhooks/github {pr, sha, prompt, title}    GitHub: a pull request changed the prompt (signed)
    POST /api/webhooks/deploy {pr, prompt}                the merged prompt is live
    POST /api/webhooks/help-center {doc, old, new, summary, by}   a help-center article was published
    GET  /api/gates, /api/samples, /api/alerts, /api/candidates, /api/cases
    POST /api/gates/{pr}/{sha}/rerun                      engineer, AI lead
    POST /api/gates/{pr}/{sha}/accept {reason}            AI lead; never over a guardrail regression
    POST /api/candidates/{id}/confirm {expected}          support lead
    POST /api/candidates/{id}/accept                      AI lead
    POST /api/samples/{day}                               queue the production check for a day
    GET  /api/jobs, /api/errors, /api/audit, /api/logs, /api/health
    POST /api/errors/{job}/retry|drop, PUT /api/settings/{key}, POST /api/worker/run
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
from dataclasses import asdict

try:
    from fastapi import Body, FastAPI, Header, HTTPException, Request
except ImportError:  # pragma: no cover
    FastAPI = None

from .platform.auth import Forbidden
from .service import Service


def make_app(svc, secret=None):
    from .platform.logs import RECENT

    app = FastAPI(title="Plumbline", version="2.0")

    def guard(fn, *a):
        try:
            return fn(*a)
        except Forbidden as e:
            raise HTTPException(403, str(e))
        except (KeyError, TypeError):
            raise HTTPException(404, "Not found.")
        except ValueError as e:
            raise HTTPException(409, str(e))

    def read(who):
        guard(svc.roles.require, who, "read")

    async def signed(request, sig):
        raw = await request.body()
        if secret:
            want = "sha256=" + hmac.new(secret.encode(), raw, hashlib.sha256).hexdigest()
            if not hmac.compare_digest(want, sig or ""):
                raise HTTPException(401, "Bad signature.")
        return json.loads(raw or b"{}")

    @app.post("/api/webhooks/github", status_code=202)
    async def github(request: Request, x_hub_signature_256: str = Header(default="")):
        b = await signed(request, x_hub_signature_256)
        return guard(svc.pull_request, b.get("pr"), b.get("sha"), b.get("prompt"), b.get("title", ""), b.get("by", "theo"))

    @app.post("/api/webhooks/deploy", status_code=202)
    async def deploy(request: Request, x_hub_signature_256: str = Header(default="")):
        b = await signed(request, x_hub_signature_256)
        guard(svc.deployed, b.get("pr"), b.get("prompt"))
        return {"ok": True}

    @app.post("/api/webhooks/help-center", status_code=202)
    async def help_center(request: Request, x_hub_signature_256: str = Header(default="")):
        b = await signed(request, x_hub_signature_256)
        guard(svc.kb_published, b.get("by"), b.get("doc"), b.get("old"), b.get("new"), b.get("summary", ""))
        return {"ok": True}

    for name in ("gates", "samples", "alerts", "candidates"):
        def lister(x_user: str = Header(...), _n=name):
            read(x_user)
            return svc.s.list(_n)
        app.get(f"/api/{name}")(lister)

    @app.get("/api/cases")
    def cases(x_user: str = Header(...)):
        read(x_user)
        return [asdict(c) for c in svc.cases.values()]

    @app.post("/api/gates/{pr}/{sha}/rerun", status_code=202)
    def rerun(pr: int, sha: str, x_user: str = Header(...)):
        return guard(svc.rerun, x_user, pr, sha)

    @app.post("/api/gates/{pr}/{sha}/accept")
    def accept(pr: int, sha: str, body: dict = Body(default={}), x_user: str = Header(...)):
        return guard(svc.accept_baseline, x_user, pr, sha, body.get("reason", ""))

    @app.post("/api/candidates/{cid}/confirm")
    def confirm(cid: str, body: dict = Body(...), x_user: str = Header(...)):
        return guard(svc.confirm, x_user, cid, body.get("expected"))

    @app.post("/api/candidates/{cid}/accept")
    def accept_case(cid: str, x_user: str = Header(...)):
        return guard(svc.accept_case, x_user, cid)

    @app.post("/api/samples/{day}", status_code=202)
    def sample(day: str, x_user: str = Header(...)):
        read(x_user)
        return svc.sample_day(day)

    @app.post("/api/worker/run")
    def worker(x_user: str = Header(...)):
        read(x_user)
        return svc.jobs.run_due()

    @app.get("/api/jobs")
    def jobs(x_user: str = Header(...)):
        read(x_user)
        return svc.jobs.list(limit=200)

    @app.get("/api/errors")
    def errors(x_user: str = Header(...)):
        read(x_user)
        return svc.jobs.list("dead")

    @app.post("/api/errors/{job_id}/{what}")
    def error_action(job_id: int, what: str, x_user: str = Header(...)):
        if what not in ("retry", "drop"):
            raise HTTPException(404, "Use retry or drop.")
        guard(svc.error_action, x_user, job_id, what)
        return svc.jobs.get(job_id)

    @app.put("/api/settings/{k}")
    def setting(k: str, body: dict = Body(...), x_user: str = Header(...)):
        guard(svc.update_setting, x_user, k, body.get("value"))
        return {"key": k, "value": svc.s.setting(k)}

    @app.get("/api/audit")
    def audit(x_user: str = Header(...)):
        read(x_user)
        return {"entries": svc.audit.entries(limit=200), "verify": svc.audit.verify()}

    @app.get("/api/logs")
    def logs(x_user: str = Header(...)):
        read(x_user)
        return list(RECENT)

    @app.get("/api/health")
    def health():
        return {"ok": True, "jobs": svc.jobs.counts(), "audit": svc.audit.verify(), "integrations": svc.integrations()}

    return app


def _service():
    from .platform.logs import setup
    from .platform.store import Store
    setup()
    os.makedirs("var", exist_ok=True)
    return make_app(Service(store=Store(os.environ.get("PLUMBLINE_DB", "var/service.db"))), os.environ.get("GITHUB_WEBHOOK_SECRET"))


app = _service() if FastAPI and os.environ.get("PLUMBLINE_SERVICE") == "1" else None
