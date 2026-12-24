"""The service: the gate on pull requests, baseline changes, production checks and new eval cases."""
import hashlib
import hmac
import json

import pytest

from evalkit.platform.adapters import Mock
from evalkit.platform.auth import Forbidden
from evalkit.platform.store import Store
from evalkit.service import ENV, Service, T0, at, demo_run


@pytest.fixture(scope="module")
def demo():
    return demo_run()


def fresh():
    clock = [float(T0)]
    svc = Service(Store(clock=lambda: clock[0]), {k: Mock(k) for k in ENV})

    def until(ts):
        while clock[0] < ts:
            svc.jobs.run_due()
            clock[0] += 60
        svc.jobs.run_due()
    return svc, clock, until


def test_the_gate_blocks_a_regression_and_a_redelivery_runs_nothing(demo):
    g = demo.s.get("gates", "58:9c41e2a")
    assert g["_status"] == "failure" and g["guard_regressions"] and "refund-timing" in g["eval_regressions"]
    statuses = [c for c in demo.adapters["GitHub"].calls if c["op"] == "status" and c["sha"] == "9c41e2a"]
    assert len(statuses) == 2 and statuses[-1]["state"] == "failure"  # the 502, then the retry
    assert len([c for c in demo.adapters["GitHub"].calls if c["op"] == "comment" and c["pr"] == 58]) == 1
    assert len([j for j in demo.jobs.list(limit=500) if j["kind"] == "gate.run" and j["payload"]["pr"] == 58]) == 1


def test_a_guardrail_regression_can_never_become_the_baseline(demo):
    whys = [e["detail"]["why"] for e in demo.audit.entries() if e["action"] == "refused" and e["target"] == "baseline.accept"]
    assert any("Engineer" in w for w in whys)
    assert any("guardrail regression is fixed, never accepted" in w for w in whys)
    assert demo.baseline["adapter"] == "replay:prompt_v1"


def test_the_ai_lead_can_accept_an_eval_only_trade_off():
    svc, _, until = fresh()
    svc.baseline = {**svc.baseline, "guard_cases": {k: False for k in svc.baseline["guard_cases"]}}  # nothing to regress
    svc.pull_request(70, "abc1234", "prompt_v2", "cheaper")
    until(at(7, 8, 5))
    with pytest.raises(Forbidden):
        svc.accept_baseline("theo", 70, "abc1234", "")
    g = svc.accept_baseline("maya", 70, "abc1234", "accepted for the saving")
    assert g["accepted"] and svc.baseline["adapter"] == "prompt_v2"


def test_production_drift_after_a_help_center_edit_opens_one_alert_that_names_it(demo):
    days = {s["day"]: s for s in demo.s.list("samples")}
    assert days["2026-12-08"]["failures"] == 0 and days["2026-12-09"]["failures"] > 0
    alerts = demo.s.list("alerts")
    assert len(alerts) == 1
    a = alerts[0]
    assert a["docs"] == ["refunds"] and a["cause"]["by"] == "jun" and "3 to 5" in a["cause"]["summary"]
    assert a["days"] == ["2026-12-09", "2026-12-10"] and a["closed"] == "2026-12-11" and a["_status"] == "closed"
    texts = [c["text"] for c in demo.adapters["Slack"].calls]
    assert any("help-center edit" in t for t in texts) and any("closed" in t for t in texts)


def test_production_failures_become_eval_cases_after_support_and_the_ai_lead(demo):
    cands = {c["case"]: c for c in demo.s.list("candidates")}
    assert set(cands) == {"refund-timing", "refund-annual-early"}
    assert all(c["_status"] == "accepted" and c["confirmed_by"] == "jun" and c["accepted_by"] == "maya" for c in cands.values())
    assert cands["refund-timing"]["seen"] > 1  # one candidate per question and reason, however often it fails
    assert demo.cases["refund-timing"].must_include == ["3 to 5 business days"]
    assert "5 to 7 business days" in demo.cases["refund-timing"].must_not_include
    assert demo.cases["refund-annual-early"].must_include == ["30 days", "in full", "3 to 5 business days"]
    whys = [e["detail"]["why"] for e in demo.audit.entries() if e["action"] == "refused" and e["target"] == "case.accept"]
    assert any("no expected answer" in w for w in whys) and any("Engineer" in w for w in whys)


def test_the_fix_passes_the_gate_on_the_new_eval_set_and_the_old_prompt_would_not(demo):
    assert demo.s.get("gates", "61:e07b3d1")["_status"] == "success"
    snap, reasons = demo.snapshot("prompt_v1")
    assert not snap.eval_cases["refund-timing"] and not snap.eval_cases["refund-annual-early"]


def test_settings_errors_and_the_help_center_need_their_roles(demo):
    assert demo.s.setting("alert_channel") == "#support-ai"
    svc, _, until = fresh()
    with pytest.raises(Forbidden):
        svc.update_setting("theo", "min_failures", 1)
    with pytest.raises(Forbidden):
        svc.kb_published("theo", "refunds", "5 to 7", "3 to 5", "")
    with pytest.raises(Forbidden):
        svc.error_action("maya", 1, "retry")


def test_a_gate_that_keeps_failing_waits_in_the_error_queue():
    svc, _, until = fresh()
    svc.adapters["GitHub"].fail_next(4, ConnectionError("GitHub API: 502"))
    svc.pull_request(80, "fff0001", "prompt_v1", "no-op")
    until(at(7, 10))
    dead = svc.jobs.list("dead")
    assert dead and dead[0]["kind"] == "gate.run"
    svc.error_action("nadia", dead[0]["id"], "retry")
    until(at(7, 10, 5))
    assert svc.s.get("gates", "80:fff0001")["_status"] == "success"


def test_audit_chain(demo):
    assert demo.audit.verify()["ok"]
    acts = {e["action"] for e in demo.audit.entries(limit=500)}
    assert {"pr.opened", "gate.failed", "gate.passed", "kb.published", "alert.opened", "alert.closed", "candidate.created",
            "candidate.confirmed", "case.updated", "deployed", "setting.changed", "refused"} <= acts


def test_api():
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient
    from evalkit.api import make_app
    from evalkit.platform.session import Sessions
    svc, _, until = fresh()
    c = TestClient(make_app(svc, secret="s3", sessions=Sessions(demo=True)))
    body = json.dumps({"pr": 90, "sha": "a1b2c3d", "prompt": "prompt_v2", "title": "x"}).encode()
    assert c.post("/api/webhooks/github", content=body, headers={"X-Hub-Signature-256": "sha256=no"}).status_code == 401
    sig = "sha256=" + hmac.new(b"s3", body, hashlib.sha256).hexdigest()
    assert c.post("/api/webhooks/github", content=body, headers={"X-Hub-Signature-256": sig}).status_code == 202
    until(at(7, 8, 5))
    assert c.get("/api/gates", headers={"X-User": "theo"}).json()[0]["passed"] is False
    assert c.post("/api/gates/90/a1b2c3d/accept", headers={"X-User": "maya"}).status_code == 403
    assert c.get("/api/cases", headers={"X-User": "nobody"}).status_code == 403
    assert len(c.get("/api/cases", headers={"X-User": "jun"}).json()) == len(svc.cases)
    assert c.get("/api/health").json()["audit"]["ok"]
