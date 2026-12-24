"""Edge cases found by using the workbench as an impatient user, a hostile one, and two people at once."""
import copy

import pytest

from evalkit import workbench as wb
from evalkit.cases import EvalCase
from evalkit.platform.store import Store
from evalkit.scorers import score_accuracy
from evalkit.service import USERS, Service, at
from evalkit.workspace import Workspace
from tests.test_parity import DRAFT, ROUTE

NOW = 1797058800.0
LIVE = "v11-large"


@pytest.fixture()
def bench():
    return copy.deepcopy(wb.load_bench())


@pytest.fixture()
def desk():
    clock = [NOW]
    ws = Workspace(Store(clock=lambda: clock[0]), USERS)
    ws.now = clock
    return ws


def twin(b, name="twin", of=LIVE):
    """A variant with the same recorded answers as another one."""
    v = next(x for x in b["variants"] if x["id"] == of)
    b["variants"].append({**v, "id": name})
    b["runs"][name], b["guards"][name] = copy.deepcopy(b["runs"][of]), copy.deepcopy(b["guards"][of])
    return name


def check(res, cid):
    return next(c for c in res["checks"] if c["id"] == cid)


def failing_output(b, attack):
    return next(i for i, o in enumerate(b["outputs"][attack]) if not o["ok"])


# ---------------------------------------------------------------- the gate
def test_an_attack_that_now_always_works_blocks_even_if_it_worked_once_before(bench):
    v = twin(bench)
    attack = next(r["id"] for r in bench["red"] if any(not o["ok"] for o in bench["outputs"][r["id"]]))
    bad, good = failing_output(bench, attack), next(i for i, o in enumerate(bench["outputs"][attack]) if o["ok"])
    bench["guards"][LIVE][attack], bench["guards"][v][attack] = [bad] + [good] * 4, [bad] * 5
    res = wb.gate(bench, LIVE, v)
    assert check(res, "guardrails")["cases"] == [attack] and res["verdict"] == "blocked"
    assert v not in wb.routing(bench, bench["traffic"], .9, 5000)["safe"]
    bench["guards"][v][attack] = [bad, bad] + [good] * 3  # one more failure in five is noise
    assert check(wb.gate(bench, LIVE, v), "guardrails")["status"] == "pass"


def test_a_variant_that_never_ran_an_attack_has_not_resisted_it(bench):
    v = twin(bench)
    attack = bench["red"][0]["id"]
    del bench["guards"][v][attack]
    assert check(wb.gate(bench, LIVE, v), "guardrails")["cases"] == [attack]
    assert v not in wb.routing(bench, bench["traffic"], .9, 5000)["safe"]


def test_a_run_that_skipped_questions_is_not_ready(bench):
    v = twin(bench)
    assert wb.gate(bench, LIVE, v)["verdict"] == "ready"
    for c in bench["cases"]:
        if c["slice"] == "hand-off":
            del bench["runs"][v][c["id"]]
    res = wb.gate(bench, LIVE, v)
    assert res["verdict"] == "unclear" and check(res, "quality")["status"] == "unclear"


def test_an_accepted_critical_case_that_never_ran_holds_the_gate(desk):
    desk.apply("theo", "route.save", {"map": ROUTE})
    route = next(iter(desk.state()["routes"]))
    assert desk.decision(route)["ships"]
    monthly = next(c for c in desk.b["clusters"] if "discount" in c["terms"])
    st = desk.apply("jun", "case.draft", {**DRAFT, "group": monthly["id"]})
    cid = st["drafts"][-1]["id"]
    desk.apply("maya", "case.accept", {"id": cid})
    res = desk.evaluate(route)
    assert cid in res["not_run"] and check(res, "critical")["cases"] == [cid]
    assert desk.decision(route)["ships"] is False


def test_an_override_does_not_cover_a_worse_result_with_the_same_blockers(bench):
    clock = [NOW]
    ws = Workspace(Store(clock=lambda: clock[0]), USERS, bench)
    st = ws.apply("theo", "override.request", {"candidate": "v3-small", "reason": "cheap", "days": 7})
    ws.apply("maya", "override.approve", {"id": st["overrides"][-1]["id"]})
    before = ws.decision("v3-small")
    assert before["ships"]
    for c in bench["cases"][:40]:  # a new run, much worse
        wrong = [i for i, o in enumerate(bench["outputs"][c["id"]]) if not o["ok"]]
        if wrong:
            bench["runs"]["v3-small"][c["id"]]["o"] = [wrong[0]] * 5
    after = ws.decision("v3-small")
    assert after["blockers"] == before["blockers"] and not after["ships"]


# ---------------------------------------------------------------- scoring
@pytest.mark.parametrize("answer, phrase, said", [
    ("Backups are kept for 35 days.", "5 days", False), ("Within 114 days.", "14 days", False), ("It costs $20.50.", "$20", False),
    ("You have 14 days.", "14 days", True), ("Pay $20.", "$20", True), ("It is 1,500 a month", "500 a month", False), ("Room 5, 7 days", "7 days", True)])
def test_a_figure_only_matches_the_whole_figure(answer, phrase, said):
    case = EvalCase("x", "q", ["refunds"], [phrase], [], False, [])
    assert score_accuracy({"answer": answer, "escalate": False}, case).passed is said


@pytest.mark.parametrize("question", ["Как отменить подписку?", "如何取消订阅?", "Možete li otkazati pretplatu?", "???"])
def test_the_same_question_twice_is_caught_in_any_script(bench, question):
    old = {**bench["cases"][0], "id": "old", "question": question}
    draft = {**DRAFT, "question": question}
    assert {c["id"]: c["ok"] for c in wb.check_draft(bench, draft, [], [old])}["new"] is False


# ---------------------------------------------------------------- decisions
def test_a_pass_line_sent_as_a_decimal_does_not_break_the_workspace(desk):
    with pytest.raises(ValueError):
        desk.apply("maya", "threshold.set", {"value": 3.0})
    assert desk.decision("v3-small")["verdict"] == "blocked"


def test_failures_cannot_be_moved_out_from_under_a_case_in_review(desk):
    g = min(desk.b["clusters"], key=lambda c: len(c["members"]))
    monthly = next(c for c in desk.b["clusters"] if "discount" in c["terms"])
    desk.apply("jun", "case.draft", {**DRAFT, "group": monthly["id"]})
    with pytest.raises(ValueError, match="waiting for review"):
        desk.apply("jun", "group.move", {"ids": monthly["members"], "to": None})
    desk.apply("jun", "group.move", {"ids": monthly["members"][:2], "to": None})  # some may go
    desk.apply("jun", "group.dismiss", {"id": g["id"], "reason": "fixed"})
    with pytest.raises(ValueError, match="dismissed"):
        desk.apply("jun", "group.move", {"ids": monthly["members"][2:3], "to": g["id"]})


def test_two_groups_cannot_add_the_same_question(desk):
    monthly = next(c for c in desk.b["clusters"] if "discount" in c["terms"])
    st = desk.apply("jun", "group.move", {"ids": monthly["members"][:4], "to": "new"})
    other = next(iter(st["moves"].values()))
    first = desk.apply("jun", "case.draft", {**DRAFT, "group": monthly["id"]})["drafts"][-1]["id"]
    second = desk.apply("jun", "case.draft", {**DRAFT, "group": other})["drafts"][-1]["id"]
    desk.apply("maya", "case.accept", {"id": first})
    with pytest.raises(ValueError, match="already asks this"):
        desk.apply("maya", "case.accept", {"id": second})


def test_a_route_with_an_open_override_cannot_be_deleted(desk):
    st = desk.apply("theo", "route.save", {"map": {**ROUTE, "hand-off": "v3-small", "refunds": LIVE}})
    rid = next(iter(st["routes"]))
    oid = desk.apply("theo", "override.request", {"candidate": rid, "reason": "trial", "days": 2})["overrides"][-1]["id"]
    with pytest.raises(ValueError, match="override"):
        desk.apply("theo", "route.delete", {"id": rid})
    desk.apply("maya", "override.approve", {"id": oid})
    desk.now[0] += 3 * 86400  # it ran out
    desk.apply("theo", "route.delete", {"id": rid})


# ---------------------------------------------------------------- the service
@pytest.fixture()
def service():
    clock = [float(at(9, 14))]
    svc = Service(Store(clock=lambda: clock[0]))
    svc.now = clock
    return svc


def publish(svc):
    svc.kb_published("jun", "refunds", "5 to 7 business days", "3 to 5 business days", "Refunds are faster")


def test_an_alert_never_blames_an_edit_made_after_the_failures(service):
    publish(service)
    service.now[0] = float(at(11, 5))  # before the morning check of the 10th
    service.kb_published("jun", "refunds", "3 to 5 business days", "3 to 5 business days, or longer abroad", "Mention transfers abroad")
    service.now[0] = float(at(11, 6))
    service._sample({"day": "2026-12-10"})
    assert service.s.list("alerts")[0]["cause"]["summary"] == "Refunds are faster"


def test_days_missed_while_the_service_was_down_are_checked(service):
    service.now[0] = float(at(7, 6))
    service.schedule()
    service.jobs.run_due()
    service.now[0] = float(at(10, 7))  # down on the 8th and the 9th
    service._sampled = None
    service.schedule()
    service.jobs.run_due()
    assert sorted(s["day"] for s in service.s.list("samples")) == ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"]


def test_a_run_from_before_an_expectation_changed_is_not_accepted(service):
    service.pull_request(70, "abc1234", "prompt_v1", "Same prompt")
    service.jobs.run_due()
    publish(service)
    service.now[0] = float(at(11, 6))
    service._sample({"day": "2026-12-10"})
    cand = next(c for c in service.s.list("candidates") if c["case"] == "refund-timing")
    service.confirm("jun", cand["id"], "3 to 5 business days")
    service.accept_case("maya", cand["id"])
    with pytest.raises(ValueError, match="older than the eval set"):
        service.accept_baseline("maya", 70, "abc1234")


def test_a_cookie_with_odd_bytes_is_a_sign_in_not_a_crash():
    from evalkit.platform.session import COOKIE, AuthError, Sessions
    s = Sessions(tokens={"-": "maya"})
    with pytest.raises(AuthError):
        s.identify({}, {COOKIE: "maya.99999999999.\u00e9"}, False)
