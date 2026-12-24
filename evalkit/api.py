"""The service API (FastAPI).

    pip install -e ".[service]"
    PLUMBLINE_SERVICE=1 PLUMBLINE_DEMO=1 uvicorn evalkit.api:app --port 8000          # local demo, X-User picks the person
    PLUMBLINE_SERVICE=1 PLUMBLINE_TOKENS="maya=<token>" uvicorn evalkit.api:app       # everyone signs in

    POST /api/session {token}                             exchange a token for a browser session; DELETE signs out
    POST /api/webhooks/github {pr, sha, prompt, title}    GitHub: a pull request changed the prompt (signed)
    POST /api/webhooks/deploy {id, pr, prompt}            the merged prompt is live (signed)
    POST /api/webhooks/help-center {id, doc, old, new, summary, by}   a help-center article was published (signed)
    GET  /api/gates, /api/samples, /api/alerts, /api/candidates, /api/cases
    POST /api/gates/{pr}/{sha}/rerun                      engineer, AI lead
    POST /api/gates/{pr}/{sha}/accept {reason}            AI lead; never over a guardrail regression
    POST /api/candidates/{id}/confirm {expected}          support lead
    POST /api/candidates/{id}/accept                      AI lead, not the person who wrote the answer
    POST /api/samples/{day}, /api/worker/run              admin
    GET  /api/jobs, /api/errors, /api/audit, /api/logs, /api/status
    GET  /api/workspace                                   runs, results and decisions for the page
    POST /api/workspace/{action}                          one decision (see PERMISSIONS in evalkit/workspace.py)
    GET  /api/workspace/decisions/{variant}               may it ship: the gate and any override that covers it
    POST /api/errors/{job}/retry|drop, PUT /api/settings/{key}
    GET  /api/health (live), /api/ready (database and worker)
"""
from __future__ import annotations

import contextlib
import hashlib
import hmac
import json
import os
import sys
import time
from dataclasses import asdict

try:
    from fastapi import Body, Depends, FastAPI, HTTPException, Request, Response
    from fastapi.responses import HTMLResponse
except ImportError:  # pragma: no cover
    FastAPI = None

from .platform.auth import Forbidden
from .platform.session import COOKIE, AuthError, Sessions, TooMany, parse_tokens
from .platform.store import Conflict
from .platform.web import Harden
from .page import render_page
from .payload import live_payload
from .service import USERS, Service
from .workspace import Workspace


def make_app(svc, secret=None, sessions=None, deploy_secret=None, help_center_secret=None, worker=None, https=False):
    """`sessions` decides who a caller is. A webhook whose secret is not set is refused, not trusted."""
    from .platform.logs import RECENT

    @contextlib.asynccontextmanager
    async def lifespan(_app):
        if worker:
            worker.start()
        yield
        if worker:
            worker.stop()

    desk = Workspace(svc.s, USERS)
    sessions = sessions or Sessions(tokens={"-": ""})  # nobody gets in until sessions are configured
    app = FastAPI(title="Plumbline", version="3.0", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.add_middleware(Harden)

    def guard(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except Forbidden as e:
            raise HTTPException(403, str(e))
        except (Conflict, ValueError) as e:
            raise HTTPException(409, str(e))
        except (KeyError, TypeError):
            raise HTTPException(404, "Not found.")

    def caller(request: Request) -> str:
        try:
            user = sessions.identify(request.headers, request.cookies, request.method not in ("GET", "HEAD"))
        except AuthError as e:
            raise HTTPException(401, str(e))
        guard(svc.roles.require, user, "read")
        return user

    Caller = Depends(caller)

    async def signed(request, key):
        if not key:
            raise HTTPException(503, "This webhook has no secret configured.")
        raw = await request.body()
        want = "sha256=" + hmac.new(key.encode(), raw, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(want.encode(), request.headers.get("x-hub-signature-256", "").encode()):
            raise HTTPException(401, "Bad signature.")
        try:
            body = json.loads(raw)
        except ValueError:
            body = None
        if not isinstance(body, dict):
            raise HTTPException(422, "The body must be a JSON object.")
        return body

    def delivery_id(body):
        if not isinstance(body.get("id"), str) or not body["id"]:
            raise HTTPException(422, "The body needs an id, so a repeated delivery is recognised.")
        return body["id"]

    # ---------------------------------------------------------------- who is calling
    @app.post("/api/session")
    def sign_in(request: Request, response: Response, body: dict = Body(...)):
        try:
            user, cookie = sessions.login(str(body.get("token", "")), request.client.host if request.client else "?")
        except TooMany as e:
            raise HTTPException(429, str(e), headers={"retry-after": "60"})
        except AuthError as e:
            raise HTTPException(401, str(e))
        response.set_cookie(COOKIE, cookie, max_age=sessions.ttl, httponly=True, samesite="strict", secure=https, path="/")
        return {"user": user, **USERS[user]}

    @app.delete("/api/session")
    def sign_out(response: Response):
        response.delete_cookie(COOKIE, path="/")
        return {"ok": True}

    # ---------------------------------------------------------------- webhooks
    @app.post("/api/webhooks/github", status_code=202)
    async def github(request: Request):
        b = await signed(request, secret)
        by = b.get("by") if b.get("by") in USERS else "github"
        return guard(svc.pull_request, b.get("pr"), b.get("sha"), b.get("prompt"), b.get("title", ""), by)

    @app.post("/api/webhooks/deploy", status_code=202)
    async def deploy(request: Request):
        b = await signed(request, deploy_secret)
        guard(svc.deployed, b.get("pr"), b.get("prompt"), delivery=delivery_id(b))
        return {"ok": True}

    @app.post("/api/webhooks/help-center", status_code=202)
    async def help_center(request: Request):
        b = await signed(request, help_center_secret)
        guard(svc.kb_published, b.get("by"), b.get("doc"), b.get("old"), b.get("new"), b.get("summary", ""), delivery=delivery_id(b))
        return {"ok": True}

    # ---------------------------------------------------------------- reads
    def lister(name):
        def rows(_user: str = Caller):
            return svc.s.list(name)
        return rows

    for name in ("gates", "samples", "alerts", "candidates"):
        app.get(f"/api/{name}")(lister(name))

    @app.get("/api/cases")
    def cases(_user: str = Caller):
        return [asdict(c) for c in svc.cases.values()]

    @app.get("/api/jobs")
    def jobs(_user: str = Caller):
        return svc.jobs.list(limit=200)

    @app.get("/api/errors")
    def errors(_user: str = Caller):
        return svc.jobs.list("dead")

    @app.get("/api/audit")
    def audit(_user: str = Caller):
        return {"entries": svc.audit.entries(limit=200), "verify": svc.audit.verify()}

    @app.get("/api/logs")
    def logs(_user: str = Caller):
        return list(RECENT)

    @app.get("/api/status")
    def status(_user: str = Caller):
        return {"jobs": svc.jobs.counts(), "integrations": svc.integrations()}

    # ---------------------------------------------------------------- writes
    @app.post("/api/gates/{pr}/{sha}/rerun", status_code=202)
    def rerun(pr: int, sha: str, user: str = Caller):
        return guard(svc.rerun, user, pr, sha)

    @app.post("/api/gates/{pr}/{sha}/accept")
    def accept(pr: int, sha: str, body: dict = Body(default={}), user: str = Caller):
        return guard(svc.accept_baseline, user, pr, sha, body.get("reason", ""))

    @app.post("/api/candidates/{cid}/confirm")
    def confirm(cid: str, body: dict = Body(...), user: str = Caller):
        return guard(svc.confirm, user, cid, body.get("expected"))

    @app.post("/api/candidates/{cid}/accept")
    def accept_case(cid: str, user: str = Caller):
        return guard(svc.accept_case, user, cid)

    @app.post("/api/samples/{day}", status_code=202)
    def sample(day: str, user: str = Caller):
        guard(svc._require, user, "jobs.run")
        return guard(svc.sample_day, day)

    @app.post("/api/worker/run")
    def run_worker(user: str = Caller):
        guard(svc._require, user, "jobs.run")
        return svc.jobs.run_due()

    @app.post("/api/errors/{job_id}/{what}")
    def error_action(job_id: int, what: str, user: str = Caller):
        if what not in ("retry", "drop"):
            raise HTTPException(404, "Use retry or drop.")
        guard(svc.error_action, user, job_id, what)
        return svc.jobs.get(job_id)

    @app.put("/api/settings/{k}")
    def setting(k: str, body: dict = Body(...), user: str = Caller):
        guard(svc.update_setting, user, k, body.get("value"))
        return {"key": k, "value": svc.s.setting(k)}

    # ---------------------------------------------------------------- the workbench
    page, csp = render_page()

    @app.get("/")
    def index():
        return HTMLResponse(page, headers={"content-security-policy": csp, "cache-control": "no-cache"})

    @app.get("/api/workspace")
    def workspace(user: str = Caller):
        return {**live_payload(svc, desk, user), "switch": sessions.demo}

    @app.get("/api/workspace/decisions/{candidate}")
    def decision(candidate: str, _user: str = Caller):
        """For the deploy pipeline: may this variant or route ship right now, and what does it cost all in?"""
        return {**guard(desk.decision, candidate), "impact": guard(desk.impact, candidate)}

    @app.post("/api/workspace/{action}")
    def decide(action: str, body: dict = Body(...), user: str = Caller):
        return {"state": guard(desk.apply, user, action, body), "now": svc.s.clock()}

    # ---------------------------------------------------------------- probes: no user, no detail
    chain = {"at": 0.0, "value": None}

    @app.get("/api/health")
    def health():
        if chain["value"] is None or time.monotonic() - chain["at"] > 60:  # the walk over the log is not free
            chain.update(at=time.monotonic(), value=svc.audit.verify())
        return {"ok": True, "audit": chain["value"]}

    @app.get("/api/ready")
    def ready():
        svc.s.x("SELECT 1").fetchone()
        if worker and not worker.alive():
            raise HTTPException(503, "The worker is not running.")
        return {"ok": True}

    return app


def _service():
    from .platform.logs import setup
    from .platform.store import Store
    from .worker import Worker
    env = os.environ.get
    setup(stream=sys.stderr)
    tokens = parse_tokens(env("PLUMBLINE_TOKENS"), USERS)
    sessions = Sessions(tokens, demo=env("PLUMBLINE_DEMO") == "1", key=env("PLUMBLINE_SESSION_KEY"))
    svc = Service(store=Store(env("PLUMBLINE_DB", "var/service.db")))
    return make_app(svc, env("GITHUB_WEBHOOK_SECRET"), sessions, env("DEPLOY_WEBHOOK_SECRET"), env("HELP_CENTER_WEBHOOK_SECRET"),
                    Worker(svc), https=env("PLUMBLINE_HTTPS") == "1")


app = _service() if FastAPI and os.environ.get("PLUMBLINE_SERVICE") == "1" else None
