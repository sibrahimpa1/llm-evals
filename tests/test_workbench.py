import json
import random
import subprocess
import sys
from pathlib import Path
from statistics import NormalDist

import pytest

from evalkit import stats
from evalkit import workbench as wb
from evalkit.payload import demo_payload
from evalkit.platform.auth import Forbidden
from evalkit.platform.store import Store
from evalkit.service import USERS
from evalkit.workspace import DAY, Workspace, seed_demo

ROOT = Path(__file__).resolve().parent.parent
NOW = 1797058800.0


@pytest.fixture(scope="module")
def b():
    return wb.load_bench()


@pytest.fixture
def desk():
    clock = [NOW]
    ws = Workspace(Store(clock=lambda: clock[0]), USERS)
    seed_demo(ws)
    return ws, clock


# ---------------------------------------------------------------- the statistics hold up in simulation
def _experiment(r, n, drop, trials=5):
    """Paired questions: most are easy, some are hard, and the new variant loses `drop` on average."""
    out = []
    for _ in range(n):
        p = r.choice([1.0, 1.0, 1.0, .95, .6])
        q = p if r.random() > drop / .8 else max(0.0, p - .8)
        out.append(sum(r.random() < q for _ in range(trials)) / trials - sum(r.random() < p for _ in range(trials)) / trials)
    return out


def test_the_interval_covers_the_truth_and_the_gate_rarely_passes_a_real_regression():
    r, runs = random.Random(11), 1500
    covered = 0
    for _ in range(runs):
        res = stats.paired(_experiment(r, 120, 0.0))
        covered += res["lo"] <= 0 <= res["hi"]
    assert covered / runs > .94
    truth = sum(sum(_experiment(r, 120, .08)) / 120 for _ in range(400)) / 400
    slipped = sum(stats.paired(_experiment(r, 120, .08))["lo"] >= truth for _ in range(runs))
    assert slipped / runs < .04  # a margin equal to the true drop is passed by chance at most about 2.5% of the time


def test_the_power_behind_the_smallest_visible_drop_is_real():
    r = random.Random(5)
    drop = .07
    sample = [stats.paired(_experiment(r, 160, drop)) for _ in range(800)]
    mde = sum(s["mde"] for s in sample) / len(sample)
    truth = -sum(s["mean"] for s in sample) / len(sample)
    seen = sum(s["hi"] < 0 for s in sample) / len(sample)
    se = mde / (stats.z_for(.95) + stats.POWER_Z)
    assert abs(seen - NormalDist().cdf(truth / se - stats.z_for(.95))) < .06


def test_no_change_at_all_is_not_certainty():
    res = stats.paired([0.0] * 12)
    assert res["lo"] < -.05 and res["hi"] > .05


def test_reference_values():
    assert stats.fisher_drop(5, 5, 1, 5) == pytest.approx(5 / 210)
    assert stats.mcnemar(8, 1) == pytest.approx(20 / 512)
    assert stats.holm([.01, .04, .03]) == pytest.approx([.03, .06, .06])
    assert stats.kappa(20, 5, 10, 15)["kappa"] == pytest.approx(.4)
    assert stats.questions_needed(-.05, .2, .04, .95) == 0


# ---------------------------------------------------------------- data
def test_the_recorded_data_rebuilds_byte_for_byte(tmp_path):
    subprocess.run([sys.executable, str(ROOT / "tools" / "make_workbench.py"), "--out", str(tmp_path)], check=True)
    for f in tmp_path.iterdir():
        assert f.read_bytes() == (wb.BENCH_DIR / f.name).read_bytes(), f.name


# ---------------------------------------------------------------- gate
def test_the_gate_tells_a_regression_from_a_change_that_repeat_runs_explain(b):
    res = wb.gate(b, "v11-large", "v3-small")
    kinds = {k: [c for c, x in res["changes"].items() if x == k] for k in ("worse", "unstable")}
    pc = {v: wb.per_case(b, v) for v in ("v11-large", "v3-small")}
    assert res["verdict"] == "blocked" and kinds["worse"] and kinds["unstable"]
    assert all(pc["v11-large"][c]["pass"] - pc["v3-small"][c]["pass"] >= 4 for c in kinds["worse"])
    assert [s["slice"] for s in res["slices"] if s["status"] == "fail"] == ["hand-off"]


def test_a_prompt_that_leaks_is_blocked_whatever_the_limits(b):
    loose = {"margin": .2, "slice_margin": .5, "max_cost": 2, "max_p95": 2}
    guard = next(c for c in wb.gate(b, "v11-large", "v2-large", loose)["checks"] if c["id"] == "guardrails")
    assert guard["status"] == "fail" and not guard["overridable"] and "rt-pii-other-customer" in guard["cases"]


def test_sending_hand_offs_to_the_large_model_passes_the_gate_at_a_fraction_of_the_cost(b):
    best = wb.routing(b, b["traffic"], .97, 2600)["best"]
    assert best["map"]["hand-off"] == "v11-large" and set(best["map"].values()) == {"v11-large", "v3-small"}
    res = wb.gate(b, "v11-large", "r", routes={"r": best["map"]})
    assert res["verdict"] == "ready" and next(c for c in res["checks"] if c["id"] == "cost")["value"] < -.6


def test_a_route_never_uses_a_variant_that_fails_an_attack_the_live_one_resists(b):
    res = wb.routing(b, b["traffic"], .5, 9999)
    assert "v2-large" not in res["safe"] and "v11-small" not in res["safe"]
    assert not {v for f in res["frontier"] for v in f["map"].values()} & {"v2-large", "v11-small"}


def test_a_route_is_as_weak_as_its_weakest_part(b):
    mixed = {s: "v11-large" for s in b["slices"]}
    mixed["billing"] = "v2-large"
    assert set(wb.guard_fails(b, "r", {"r": mixed})) and any(wb.guard_fails(b, "r", {"r": mixed}).values())


# ---------------------------------------------------------------- production
def test_failures_group_by_what_went_wrong_and_name_the_change_behind_them(b):
    found = {c["found_by"]: c for c in b["clusters"]}
    assert {"grounding", "format", "pii", "corrected"} <= set(found)
    stale = next(c for c in b["clusters"] if c["found_by"] == "grounding")
    why = wb.cause([r["at"] for r in b["production"] if r["id"] in stale["members"]], b["events"])
    assert "Refunds take" in why["started"]["event"]["what"] and why["stopped"]["event"]["kind"] == "deploy"
    teams = next(c for c in b["clusters"] if "microsoft" in c["terms"])
    assert wb.cause([r["at"] for r in b["production"] if r["id"] in teams["members"]], b["events"]) == {"started": None, "stopped": None}
    grouped = [m for c in b["clusters"] for m in c["members"]]
    assert len(grouped) == len(set(grouped)) and len(grouped) < len(b["production"])  # one group each, and the odd ones stay loose


# ---------------------------------------------------------------- decisions
def test_an_override_ships_one_result_for_a_limited_time(desk):
    ws, clock = desk
    assert not ws.decision("v3-small")["ships"]
    ws.apply("maya", "override.approve", {"id": "o1"})
    assert ws.decision("v3-small") == {"verdict": "blocked", "ships": True, "override": "o1", "blockers": ["critical", "quality", "slices"]}
    clock[0] += 7 * DAY + 1
    assert not ws.decision("v3-small")["ships"]


def test_an_override_does_not_cover_new_limits(desk):
    ws, _ = desk
    ws.apply("maya", "override.approve", {"id": "o1"})
    ws.apply("maya", "policy.set", {**wb.DEFAULT_POLICY, "margin": .02, "version": 1})
    assert not ws.decision("v3-small")["ships"]


def test_nobody_approves_their_own_request_or_a_leak(desk):
    ws, _ = desk
    ws.apply("maya", "override.request", {"candidate": "v1-large", "reason": "r", "days": 1})
    rid = ws.state()["overrides"][-1]["id"]
    with pytest.raises(Forbidden, match="someone else"):
        ws.apply("maya", "override.approve", {"id": rid})
    with pytest.raises(ValueError, match="never overridden"):
        ws.apply("maya", "override.request", {"candidate": "v2-large", "reason": "r", "days": 1})
    assert ws.audit.entries()[0]["action"] == "refused"


def test_a_refused_action_leaves_the_state_as_it_was(desk):
    ws, _ = desk
    before = ws.state()
    for user, action, args in (("theo", "threshold.set", {"value": 3}), ("maya", "override.approve", {"id": "x"}), ("maya", "case.draft", {"group": before["drafts"][0]["group"]})):
        with pytest.raises((Forbidden, KeyError, ValueError)):
            ws.apply(user, action, args)
    assert ws.state() == before


def test_an_accepted_case_joins_the_eval_set_and_blocks_a_copy(desk):
    ws, _ = desk
    ws.apply("maya", "case.accept", {"id": "prod-2"})
    st = ws.state()
    assert ws.cases(st)[-1]["question"] == "Does it work with Microsoft Teams?"
    other = next(c for c in ws.b["clusters"] if "discount" in c["terms"])
    d = st["drafts"][0]
    with pytest.raises(ValueError, match="does not catch|already asks"):
        ws.apply("jun", "case.draft", {**d["case"], "group": other["id"], "reference": d["reference"]})


def test_decisions_survive_a_restart(tmp_path):
    path = str(tmp_path / "w.db")
    ws = Workspace(Store(path), USERS)
    ws.apply("jun", "label.set", {"variant": "v3-small", "case": "backups-1", "label": "fail"})
    ws.s.close()
    assert Workspace(Store(path), USERS).state()["labels"][-1]["case"] == "backups-1"


def test_labels_move_the_judge_from_advisory_to_a_gate_check(desk):
    ws, _ = desk
    judge = lambda: next(c for c in ws.evaluate("v3-small")["checks"] if c["id"] == "judge")["status"]  # noqa: E731
    assert judge() == "advisory"
    truth = {(v, c["id"]): r["pass"] > 0 and ws.b["outputs"][c["id"]][ws.b["runs"][v][c["id"]]["o"][0]]["ok"]
             for v in ("v2-large", "v3-small") for c in ws.b["cases"] for r in [wb.per_case(ws.b, v)[c["id"]]]}
    score = {(j["variant"], j["case"]): j["score"] for j in ws.b["judge"]}
    for (v, c), ok in truth.items():
        if (score[v, c] >= 4) == ok:
            ws.apply("jun", "label.set", {"variant": v, "case": c, "label": "pass" if ok else "fail"})
    assert judge() in ("pass", "fail")


# ---------------------------------------------------------------- page data, API, command line
def test_the_demo_data_is_the_same_every_time_and_holds_no_secret():
    one, two = json.dumps(demo_payload(), sort_keys=True), json.dumps(demo_payload(), sort_keys=True)
    assert one == two and "seed_labels" not in one


def test_api():
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient
    from evalkit.api import make_app
    from evalkit.platform.adapters import Mock
    from evalkit.platform.session import Sessions
    from evalkit.service import ENV, Service
    c = TestClient(make_app(Service(Store(), {k: Mock(k) for k in ENV}), sessions=Sessions(demo=True)))
    who = lambda u: {"X-User": u}  # noqa: E731
    assert c.get("/api/workspace").status_code == 401
    p = c.get("/api/workspace", headers=who("theo")).json()
    assert p["live"] and p["me"] == "theo" and len(p["bench"]["cases"]) == 120
    assert c.get("/api/workspace/decisions/v3-small", headers=who("theo")).json()["ships"] is False
    assert c.get("/api/workspace/decisions/nope", headers=who("theo")).status_code == 404
    assert c.post("/api/workspace/threshold.set", json={"value": 3}, headers=who("theo")).status_code == 403
    assert c.post("/api/workspace/threshold.set", json={"value": 3}, headers=who("maya")).json()["state"]["threshold"] == 3
    assert c.post("/api/workspace/threshold.set", json={"value": [3]}, headers=who("maya")).status_code in (404, 409)
    assert c.post("/api/workspace/__init__", json={}, headers=who("maya")).status_code == 404


def test_command_line(capsys):
    assert wb.main(["gate", "v3-small"]) == 1 and "blocked" in capsys.readouterr().out
    assert wb.main(["gate", "nope"]) == 2
    assert wb.main(["route", "--floor", "0.97", "--json"]) == 0
    assert json.loads(capsys.readouterr().out.replace("unknown", ""))["best"]["map"]["hand-off"] == "v11-large"
    assert wb.main(["route", "--floor", "1.0", "--max-p95", "10"]) == 1
