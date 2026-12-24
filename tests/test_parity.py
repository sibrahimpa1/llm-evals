"""The page computes with web/engine.js, the service and the command line with Python. Same input, same answer."""
import json
import os
import random
import shutil
import subprocess
from pathlib import Path

import pytest

from evalkit import stakes
from evalkit import workbench as wb
from evalkit.platform.auth import Forbidden
from evalkit.platform.store import Store
from evalkit.scorers import says
from evalkit.service import USERS
from evalkit.workspace import PERMISSIONS, Workspace, seed_demo

NOW = 1797058800.0
ROUTE = {"refunds": "v3-small", "billing": "v3-small", "security": "v3-small", "integrations": "v3-small", "account": "v3-small", "hand-off": "v11-large"}
DRAFT = {"group": None, "slice": "billing", "question": "Is the yearly 20% discount also given when we pay month by month?", "context_docs": ["billing"], "must_include": ["annual"],
         "must_not_include": ["you get 20% off on your monthly", "applied the 20%", "applies to monthly"], "expect_escalate": False, "critical": True,
         "reference": "No. The 20% discount needs annual payment. Monthly billing has no discount."}


def scenario(b):
    monthly = next(c for c in b["clusters"] if "discount" in c["terms"])
    leak = next(c for c in b["clusters"] if c["found_by"] == "pii")
    draft = {**DRAFT, "group": monthly["id"]}
    policy = {"confidence": .9, "margin": .06, "slice_margin": .1, "max_cost": .25, "max_p95": .3}
    return [
        ["theo", "override.approve", {"id": "o1"}], ["theo", "threshold.set", {"value": 3}], ["nobody", "label.set", {}], ["maya", "nope", {}],
        ["maya", "override.approve", {"id": "o1"}], ["maya", "override.approve", {"id": "o1"}], ["maya", "override.approve", {"id": "o9"}],
        ["maya", "override.request", {"candidate": "v2-large", "reason": "x", "days": 3}], ["maya", "override.request", {"candidate": "v11-large", "reason": "x", "days": 3}],
        ["maya", "override.request", {"candidate": "v3-small", "reason": "x", "days": 3}],
        ["maya", "override.request", {"candidate": "v3-small", "reason": "again, after it ran out", "days": 3}, 8 * 86400],
        ["maya", "override.approve", {"id": "o3"}], ["maya", "override.revoke", {"id": "o3"}], ["maya", "override.revoke", {"id": "o3"}],
        ["theo", "override.request", {"candidate": "v1-large", "reason": " ", "days": 3}], ["theo", "override.request", {"candidate": "v1-large", "reason": "r", "days": 2.5}],
        ["theo", "override.request", {"candidate": "v1-large", "reason": "r", "days": 15}], ["theo", "override.request", {"candidate": "v1-large", "reason": "r", "days": 2}],
        ["maya", "policy.set", {**policy, "version": 9}], ["maya", "policy.set", {**policy, "margin": .9, "version": 1}], ["maya", "policy.set", {**policy, "version": 1}],
        ["maya", "override.approve", {"id": "o4"}],
        ["jun", "label.set", {"variant": "v3-small", "case": "backups-1", "label": "fail"}, 5], ["jun", "label.set", {"variant": "v3-small", "case": "backups-1", "label": "pass"}],
        ["jun", "label.set", {"variant": "v3-small", "case": "backups-1", "label": "maybe"}], ["jun", "label.set", {"variant": "v9", "case": "backups-1", "label": "pass"}],
        ["jun", "label.clear", {"variant": "v3-small", "case": "backups-1"}], ["jun", "label.clear", {"variant": "v3-small", "case": "backups-1"}],
        ["maya", "threshold.set", {"value": 6}], ["maya", "threshold.set", {"value": 3}],
        ["jun", "case.accept", {"id": "prod-2"}], ["maya", "case.accept", {"id": "prod-2"}], ["maya", "case.return", {"id": "prod-2"}],
        ["maya", "case.draft", {**draft, "group": "c-zzz"}], ["maya", "case.draft", {**draft, "context_docs": []}], ["maya", "case.draft", {**draft, "slice": "x"}],
        ["maya", "case.draft", {**draft, "must_include": ["x"] * 9}], ["maya", "case.draft", {**draft, "reference": "Yes, 20% off."}],
        ["maya", "case.draft", {**draft, "must_include": [], "must_not_include": []}], ["maya", "case.draft", {**draft, "question": "Is it cheaper to pay for a year?"}],
        ["maya", "case.draft", draft], ["maya", "case.accept", {"id": "prod-5"}], ["maya", "group.dismiss", {"id": monthly["id"], "reason": "fixed"}],
        ["jun", "case.return", {"id": "prod-5", "note": "add the plan"}], ["maya", "group.dismiss", {"id": monthly["id"], "reason": "because"}],
        ["maya", "group.dismiss", {"id": monthly["id"], "reason": "fixed"}], ["maya", "group.reopen", {"id": monthly["id"]}], ["maya", "group.reopen", {"id": monthly["id"]}],
        ["jun", "group.move", {"ids": leak["members"][:2], "to": "new"}], ["jun", "group.move", {"ids": leak["members"][2:3], "to": monthly["id"]}],
        ["jun", "group.move", {"ids": leak["members"][3:4], "to": None}], ["jun", "group.move", {"ids": ["p999"], "to": None}], ["jun", "group.move", {"ids": [], "to": None}],
        ["theo", "stakes.set", {"volume": 1, "wrong_cost": 1}], ["maya", "stakes.set", {"volume": 90000, "wrong_cost": 2.5}], ["maya", "stakes.set", {"volume": 1.5, "wrong_cost": 2}],
        ["maya", "stakes.set", {"volume": 0, "wrong_cost": 2}], ["maya", "stakes.set", {"volume": 10, "wrong_cost": -1}], ["maya", "stakes.set", {"volume": 10, "wrong_cost": True}],
        ["theo", "route.save", {"map": {"refunds": "v3-small"}}], ["theo", "route.save", {"map": ROUTE}], ["theo", "route.save", {"map": ROUTE}],
        ["theo", "override.request", {"candidate": "route-7", "reason": "r", "days": 1}], ["theo", "route.delete", {"id": "route-7"}], ["theo", "route.delete", {"id": "route-7"}],
        ["maya", "group.dismiss", {"id": leak["id"], "reason": "fixed"}], ["jun", "group.move", {"ids": monthly["members"][:1], "to": leak["id"]}],
        ["jun", "case.draft", {**draft, "critical": False}], ["jun", "group.move", {"ids": monthly["members"] + leak["members"][2:3], "to": None}],
        ["jun", "group.move", {"ids": monthly["members"][:4] * 2, "to": "new"}], ["jun", "case.draft", {**draft, "group": "g9"}],
        ["maya", "case.accept", {"id": "prod-8"}], ["maya", "case.accept", {"id": "prod-10"}], ["theo", "route.save", {"map": {**ROUTE, "refunds": "v11-large"}}], ["theo", "override.request", {"candidate": "route-11", "reason": "r", "days": 1}],
        ["theo", "route.save", {"map": {**ROUTE, "hand-off": "v3-small", "refunds": "v11-large"}}], ["theo", "override.request", {"candidate": "route-12", "reason": "r", "days": 1}],
        ["theo", "route.delete", {"id": "route-12"}], ["maya", "override.approve", {"id": "o13"}], ["theo", "route.delete", {"id": "route-12"}, 2 * 86400],
    ]


def same(a, b, path=""):
    if isinstance(a, bool) or a is None or isinstance(a, str):
        assert a == b, path
    elif isinstance(a, (int, float)):
        assert b == pytest.approx(a, abs=1e-7), path
    elif isinstance(a, dict):
        assert set(a) == set(b), path
        for k in a:
            same(a[k], b[k], f"{path}.{k}")
    else:
        assert len(a) == len(b), path
        for i, (x, y) in enumerate(zip(a, b)):
            same(x, y, f"{path}[{i}]")


@pytest.fixture(scope="module")
def both():
    if not shutil.which("node"):
        assert not os.environ.get("CI"), "CI has to run the parity check"
        pytest.skip("node is not installed")
    b, r = wb.load_bench(), random.Random(4)
    clock = [NOW]
    ws = Workspace(Store(clock=lambda: clock[0]), USERS)
    seed_demo(ws)
    state, steps = ws.state(), scenario(b)
    pairs = [("v11-large", v["id"]) for v in b["variants"]] + [("v1-large", "v3-small"), ("v11-large", "route-9"), ("route-9", "v3-small")]
    asks = {"gates": [], "summaries": [[v["id"], {}] for v in b["variants"]] + [["route-9", {"route-9": ROUTE}]], "routing": []}
    for x, y in pairs:
        for _ in range(4):
            policy = {k: round(r.uniform(*wb.POLICY_LIMITS[k]), 3) for k in wb.DEFAULT_POLICY}
            asks["gates"].append([x, y, policy, {"route-9": ROUTE}, r.randint(2, 5), r.random() < .5])
    for floor, p95 in ((.97, 2600), (.95, 1200), (.999, 5000), (.9, 100)):
        asks["routing"].append([{s: r.randint(0, 40) for s in b["slices"]}, floor, p95])
    asks["routing"] += [[b["traffic"], .96, 3000, ["v1-large", "v3-small"]], [b["traffic"], .96, 3000, []]]
    asks["impact"] = [[x, y, {s: r.randint(0, 9) for s in b["slices"]}, {"route-9": ROUTE}, .9] for x, y in pairs] + [["v11-large", "v3-small", b["traffic"], {}, .95]]
    asks["cheapest"] = [[b["traffic"], 2600], [b["traffic"], 1200], [b["traffic"], 100], [{s: r.randint(0, 9) for s in b["slices"]}, 9000, ["v1-large", "v3-small"]]]
    drafts = [[{**DRAFT, "must_not_include": DRAFT["must_not_include"][:n], "must_include": m, "reference": ref}, c["members"]]
              for c in b["clusters"] for n in (0, 3) for m in ([], ["annual"]) for ref in (DRAFT["reference"], "Ask lea@example.org about 20%.", "Call 4111 1111 1111 1111")]
    finds = [["Kept for 35 days.", "5 days"], ["Kept for 35 days.", "35 days"], ["$20.50", "$20"], ["1,500 a month", "500"], ["a+b (c) 7", "(c) 7"], ["ŠTO 5", "što 5"]]
    drafts += [[{**DRAFT, "question": q}, []] for q in ("Как отменить подписку?", "Možete li?", "???")]
    sent = json.dumps({"finds": finds, "bench": b, "asks": asks, "scenario": steps, "users": USERS, "state": state, "now": NOW, "drafts": drafts})
    run = subprocess.run(["node", str(Path(__file__).with_name("parity.js"))], input=sent, capture_output=True, text=True, timeout=120)
    assert run.returncode == 0, run.stderr[-2000:]
    same([says(a, p) for a, p in finds], json.loads(run.stdout)["finds"])
    return b, ws, clock, asks, steps, drafts, json.loads(run.stdout)


def test_every_recorded_answer_scores_the_same(both):
    b, js = both[0], both[-1]
    same([[[o["ok"], o["failed"]] for o in b["outputs"][c["id"]]] for c in b["cases"]], js["scores"])


def test_gates_and_summaries(both):
    b, asks, js = both[0], both[3], both[-1]
    same([wb.gate(b, *a) for a in asks["gates"]], js["gates"])
    same([wb.summary(b, *a) for a in asks["summaries"]], js["summaries"])


def test_routing(both):
    b, asks, js = both[0], both[3], both[-1]
    same([wb.routing(b, *a) for a in asks["routing"]], js["routing"])


def test_the_price_of_a_wrong_answer(both):
    b, asks, js = both[0], both[3], both[-1]
    same([stakes.impact(b, *a) for a in asks["impact"]], js["impact"])
    same([stakes.monthly(stakes.impact(b, *a), 4e4, 4) for a in asks["impact"]], js["monthly"])
    same([stakes.cheapest(b, *a) for a in asks["cheapest"]], js["cheapest"])


def test_judge_queue_and_causes(both):
    b, drafts, js = both[0], both[5], both[-1]
    same([wb.calibration(b, b["seed_labels"], t) for t in (2, 3, 4, 5)], js["calibration"])
    same([wb.label_queue(b, b["seed_labels"], u, 600) for u in ("maya", "jun")], js["queue"])
    same([wb.cause([r["at"] for r in b["production"] if r["id"] in c["members"]], b["events"]) for c in b["clusters"]], js["cause"])
    same([[x["ok"] for x in wb.check_draft(b, d, [r for r in b["production"] if r["id"] in m], b["cases"])] for d, m in drafts], js["drafts"])


def test_every_decision_ends_the_same_and_the_scenario_reaches_every_action(both):
    _, ws, clock, _, steps, _, js = both
    done = set()
    for step, theirs in zip(steps, js["steps"]):
        user, action, args = step[:3]
        clock[0] += step[3] if len(step) > 3 else 0
        try:
            ws.apply(user, action, args)
            mine = ["ok", ws.state()]
            done.add(action)
        except Forbidden as e:
            mine = [403, str(e)]
        except KeyError:
            mine = [404, "Not found."]
        except ValueError as e:
            mine = [409, str(e)]
        same(mine, theirs, str(step))
    assert done == set(PERMISSIONS)
