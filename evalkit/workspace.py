"""What people decide in the workbench, and who may decide it: overrides, limits, labels, the judge's pass
line, failure groups, new eval cases and routes. One action, one small change, checked against the state as it
is at that moment, saved in the same transaction as its audit entry.

web/engine.js has the same rules for the page without a server; tests/test_parity.py runs one scenario
through both."""
from __future__ import annotations

import copy
import math
from typing import Dict, List

from .platform.audit import Audit
from .platform.auth import Forbidden, Roles
from .stakes import DEFAULT_STAKES, STAKES_LIMITS, impact, monthly
from .workbench import DEFAULT_POLICY, POLICY_LIMITS, blockers, calibration, check_draft, gate, load_bench

LEAD, ENG, SUP, ADM = "AI lead", "Engineer", "Support lead", "Admin"
PERMISSIONS = {
    "policy.set": [LEAD], "override.request": [ENG, LEAD], "override.approve": [LEAD], "override.revoke": [LEAD],
    "label.set": [SUP, LEAD], "label.clear": [SUP, LEAD], "threshold.set": [LEAD],
    "group.dismiss": [SUP, LEAD], "group.reopen": [SUP, LEAD], "group.move": [SUP, LEAD],
    "case.draft": [SUP, LEAD], "case.accept": [LEAD], "case.return": [LEAD, SUP],
    "route.save": [ENG, LEAD], "route.delete": [ENG, LEAD], "stakes.set": [LEAD],
}
DAY = 86400
DISMISS = ("not a failure", "fixed", "will not fix")


def text(value, name: str, limit: int, empty: bool = False) -> str:
    if not isinstance(value, str) or len(value) > limit or not (empty or value.strip()):
        raise ValueError(f"{name} must be text, up to {limit} characters")
    return value.strip()


def number(value, name: str, lo: float, hi: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not lo <= value <= hi:
        raise ValueError("{} must be from {} to {}".format(name, *(int(x) if x == int(x) else f"{x:g}" for x in (lo, hi))))
    return value


def phrases(value, name: str) -> List[str]:
    if not isinstance(value, list) or len(value) > 8:
        raise ValueError(f"{name} takes up to 8 phrases")
    return [text(x, name, 80) for x in value]


class Workspace:
    def __init__(self, store, users: Dict[str, dict], bench: dict = None):
        self.s, self.users, self.b = store, users, bench or load_bench()
        self.roles, self.audit = Roles(users, PERMISSIONS), Audit(store)
        if self.s.get("workspace", "state") is None:
            self.s.put("workspace", "state", {
                "policy": {**DEFAULT_POLICY, "version": 1}, "threshold": 4, "overrides": [], "labels": copy.deepcopy(self.b["seed_labels"]),
                "groups": {}, "moves": {}, "drafts": [], "routes": {}, "next": 1})

    # ---------------------------------------------------------------- reads
    def state(self) -> dict:
        return {"stakes": dict(DEFAULT_STAKES), **{k: v for k, v in self.s.get("workspace", "state").items() if not k.startswith("_")}}

    def cases(self, st: dict) -> List[dict]:
        return self.b["cases"] + [d["case"] for d in st["drafts"] if d["status"] == "accepted"]

    def members(self, st: dict, gid: str) -> List[str]:
        base = {m: g["id"] for g in self.b["clusters"] for m in g["members"]}
        return [r["id"] for r in self.b["production"] if st["moves"].get(r["id"], base.get(r["id"])) == gid]

    def evaluate(self, candidate: str, baseline: str = None, st: dict = None) -> dict:
        st = st or self.state()
        baseline = baseline or self.b["variants"][0]["id"]
        self._variant(st, candidate)
        self._variant(st, baseline)
        trusted = calibration(self.b, st["labels"], st["threshold"])["trusted"]
        return gate(self.b, baseline, candidate, st["policy"], st["routes"], st["threshold"], trusted, self.cases(st)[len(self.b["cases"]):])

    @staticmethod
    def evidence(res: dict, st: dict) -> str:
        """What an override was given for. When any part changes, the override no longer covers it."""
        route = ",".join(f"{k}:{v}" for k, v in sorted(st["routes"].get(res["candidate"], {}).items()))
        by_id = {c["id"]: c for c in res["checks"]}
        found = ",".join(f"{k}:{math.floor(by_id[k]['value'] * 1000 + 0.5)}:{len(by_id[k]['cases'])}" for k in blockers(res))
        return "|".join([res["baseline"], res["candidate"], route, str(st["policy"]["version"]), found])

    def decision(self, candidate: str, st: dict = None) -> dict:
        st = st or self.state()
        res = self.evaluate(candidate, st=st)
        now, ev = self.s.clock(), self.evidence(res, st)
        live = next((o for o in st["overrides"] if o["candidate"] == candidate and o["status"] == "active" and o["until"] > now and o["evidence"] == ev), None)
        return {"verdict": res["verdict"], "ships": res["verdict"] == "ready" or live is not None, "override": live and live["id"], "blockers": blockers(res)}

    def impact(self, candidate: str) -> dict:
        """What shipping it instead of the live variant means in a month, at the price set for a wrong answer."""
        st = self.state()
        self._variant(st, candidate)
        money = impact(self.b, self.b["variants"][0]["id"], candidate, self.b["traffic"], st["routes"], st["policy"]["confidence"])
        return {**money, **st["stakes"], "monthly": monthly(money, **st["stakes"])}

    def _variant(self, st: dict, vid) -> None:
        if vid not in st["routes"] and vid not in {v["id"] for v in self.b["variants"]}:
            raise KeyError(vid)

    # ---------------------------------------------------------------- writes
    def apply(self, user: str, action: str, args: dict) -> dict:
        if action not in PERMISSIONS or not isinstance(args, dict):
            raise KeyError(action)
        with self.s.lock:
            try:
                who = self.roles.require(user, action)
                st = self.state()
                with self.s.tx():
                    target, detail = getattr(self, "_" + action.replace(".", "_"))(st, user, args)
                    self.s.put("workspace", "state", st)
                    self.audit.record(user, action, target, detail, who["role"])
            except Forbidden as e:
                self.audit.record(user, "refused", action, {"why": str(e)}, self.users.get(user, {}).get("role"))
                raise
        return st

    def _policy_set(self, st, user, a):
        if a.get("version") != st["policy"]["version"]:
            raise ValueError("the limits changed while you were editing")
        new = {k: number(a.get(k), k, *POLICY_LIMITS[k]) for k in DEFAULT_POLICY}
        old = {k: st["policy"][k] for k in DEFAULT_POLICY}
        st["policy"] = {**new, "version": st["policy"]["version"] + 1}
        return "policy", {k: [old[k], new[k]] for k in new if old[k] != new[k]}

    def _stakes_set(self, st, user, a):
        new = {k: number(a.get(k), k.replace("_", " "), *STAKES_LIMITS[k]) for k in DEFAULT_STAKES}
        if int(new["volume"]) != new["volume"]:
            raise ValueError("volume must be a whole number")
        new["volume"], old, st["stakes"] = int(new["volume"]), st["stakes"], new
        return "stakes", {k: [old[k], new[k]] for k in new if old[k] != new[k]}

    def _override_request(self, st, user, a):
        cand = a.get("candidate")
        res = self.evaluate(cand, st=st)
        if res["verdict"] == "ready":
            raise ValueError("nothing to override")
        if any(c["status"] == "fail" and not c["overridable"] for c in res["checks"]):
            raise ValueError("a guardrail failure is fixed, never overridden")
        days = number(a.get("days"), "days", 1, 14)
        if int(days) != days:
            raise ValueError("days must be a whole number")
        ev = self.evidence(res, st)
        if any(o["evidence"] == ev and (o["status"] == "requested" or o["status"] == "active" and o["until"] > self.s.clock()) for o in st["overrides"]):
            raise ValueError("there is already an override for this")
        oid = f"o{st['next']}"
        st["next"] += 1
        st["overrides"].append({"id": oid, "candidate": cand, "evidence": ev, "blockers": blockers(res), "reason": text(a.get("reason"), "reason", 300),
                                "days": int(days), "by": user, "at": self.s.clock(), "status": "requested", "approved_by": None, "until": None})
        return oid, {"candidate": cand, "blockers": blockers(res), "days": int(days)}

    def _find(self, rows, rid):
        row = next((r for r in rows if r["id"] == rid), None)
        if row is None:
            raise KeyError(rid)
        return row

    def _override_approve(self, st, user, a):
        o = self._find(st["overrides"], a.get("id"))
        if o["status"] != "requested":
            raise ValueError("this request is already closed")
        if o["by"] == user:
            raise Forbidden("someone else has to approve your request")
        if self.evidence(self.evaluate(o["candidate"], st=st), st) != o["evidence"]:
            raise ValueError("the result changed since this was requested")
        o.update(status="active", approved_by=user, until=self.s.clock() + o["days"] * DAY)
        return o["id"], {"candidate": o["candidate"], "blockers": o["blockers"], "days": o["days"]}

    def _override_revoke(self, st, user, a):
        o = self._find(st["overrides"], a.get("id"))
        if o["status"] not in ("requested", "active"):
            raise ValueError("this request is already closed")
        o["status"] = "declined" if o["status"] == "requested" else "revoked"
        return o["id"], {"candidate": o["candidate"], "status": o["status"]}

    def _item(self, a):
        if not any(j["variant"] == a.get("variant") and j["case"] == a.get("case") for j in self.b["judge"]):
            raise KeyError("answer")
        return a["variant"], a["case"]

    def _label_set(self, st, user, a):
        v, c = self._item(a)
        if a.get("label") not in ("pass", "fail"):
            raise ValueError("label must be pass or fail")
        st["labels"] = [x for x in st["labels"] if (x["variant"], x["case"], x["by"]) != (v, c, user)]
        st["labels"].append({"variant": v, "case": c, "by": user, "label": a["label"], "at": self.s.clock()})
        return f"{v}/{c}", {"label": a["label"]}

    def _label_clear(self, st, user, a):
        v, c = self._item(a)
        kept = [x for x in st["labels"] if (x["variant"], x["case"], x["by"]) != (v, c, user)]
        if len(kept) == len(st["labels"]):
            raise KeyError("label")
        st["labels"] = kept
        return f"{v}/{c}", {}

    def _threshold_set(self, st, user, a):
        t, old = a.get("value"), st["threshold"]
        if not isinstance(t, int) or isinstance(t, bool) or t not in (2, 3, 4, 5):
            raise ValueError("the pass line must be 2, 3, 4 or 5")
        st["threshold"] = t
        return "judge", {"from": old, "to": t}

    def _group(self, st, gid):
        if not isinstance(gid, str) or not self.members(st, gid):
            raise KeyError(gid)
        return gid

    def _group_dismiss(self, st, user, a):
        gid = self._group(st, a.get("id"))
        if a.get("reason") not in DISMISS:
            raise ValueError("choose a reason")
        if any(d["group"] == gid and d["status"] == "review" for d in st["drafts"]):
            raise ValueError("a case from this group is waiting for review")
        st["groups"][gid] = {"status": "dismissed", "reason": a["reason"], "by": user}
        return gid, {"reason": a["reason"]}

    def _group_reopen(self, st, user, a):
        if st["groups"].pop(a.get("id"), None) is None:
            raise KeyError(a.get("id"))
        return a["id"], {}

    def _group_move(self, st, user, a):
        """Put failures in another group, or in a new one."""
        ids, to = a.get("ids"), a.get("to")
        known = {r["id"] for r in self.b["production"]}
        if not isinstance(ids, list) or not ids or len(ids) > 200 or not all(isinstance(i, str) and i in known for i in ids):
            raise KeyError("failure")
        if to == "new":
            to = f"g{st['next']}"
            st["next"] += 1
        elif to is not None:
            if self._group(st, to) in st["groups"]:
                raise ValueError("this group was dismissed: reopen it first")
        for i in ids:
            st["moves"][i] = to
        if any(d["status"] == "review" and not self.members(st, d["group"]) for d in st["drafts"]):
            raise ValueError("a case from this group is waiting for review")
        return to or "loose", {"count": len(set(ids))}

    def _case_draft(self, st, user, a):
        gid = self._group(st, a.get("group"))
        if any(d["group"] == gid and d["status"] in ("review", "accepted") for d in st["drafts"]):
            raise ValueError("this group already has a case")
        docs = a.get("context_docs")
        if not isinstance(docs, list) or not docs or not all(isinstance(d, str) and d in self.b["kb"] for d in docs):
            raise ValueError("choose at least one document")
        if a.get("slice") not in self.b["slices"]:
            raise ValueError("choose a topic")
        cid = f"prod-{st['next']}"
        case = {"id": cid, "slice": a["slice"], "critical": a.get("critical") is True, "question": text(a.get("question"), "question", 400), "context_docs": docs,
                "must_include": phrases(a.get("must_include"), "must include"), "must_not_include": phrases(a.get("must_not_include"), "must not include"),
                "expect_escalate": a.get("expect_escalate") is True}
        reference = text(a.get("reference"), "reference", 600)
        self._proves(st, gid, case, reference)
        st["next"] += 1
        st["drafts"].append({"id": cid, "group": gid, "case": case, "reference": reference, "status": "review", "by": user, "at": self.s.clock(), "decided_by": None, "note": None})
        return cid, {"group": gid}

    def _proves(self, st, gid, case, reference):
        mine = set(self.members(st, gid))
        rows = [r for r in self.b["production"] if r["id"] in mine]
        bad = [c["id"] for c in check_draft(self.b, {**case, "reference": reference}, rows, self.cases(st)) if not c["ok"]]
        if bad:
            raise ValueError({"reference": "the reference answer fails its own case", "catches": "the case does not catch this failure",
                              "new": "an eval case already asks this"}[bad[0]])

    def _review(self, st, a):
        d = self._find(st["drafts"], a.get("id"))
        if d["status"] != "review":
            raise ValueError("this case is not waiting for review")
        return d

    def _case_accept(self, st, user, a):
        d = self._review(st, a)
        if d["by"] == user:
            raise Forbidden("someone else has to review your case")
        self._proves(st, d["group"], d["case"], d["reference"])  # the group or the set may have changed since
        d.update(status="accepted", decided_by=user)
        return d["id"], {"group": d["group"]}

    def _case_return(self, st, user, a):
        d = self._review(st, a)
        d.update(status="returned", decided_by=user, note=text(a.get("note", ""), "note", 300, empty=True))
        return d["id"], {"group": d["group"], "note": d["note"]}

    def _route_save(self, st, user, a):
        split = a.get("map")
        if not isinstance(split, dict) or sorted(split) != sorted(self.b["slices"]) or not all(x in {v["id"] for v in self.b["variants"]} for x in split.values()):
            raise ValueError("a route names one variant for every topic")
        if split in st["routes"].values():
            raise ValueError("this route is already saved")
        if len(st["routes"]) >= 6:
            raise ValueError("delete a route first: six is the limit")
        rid = f"route-{st['next']}"
        st["next"] += 1
        st["routes"][rid] = {s: split[s] for s in self.b["slices"]}
        return rid, {"map": st["routes"][rid]}

    def _route_delete(self, st, user, a):
        if not isinstance(a.get("id"), str) or a["id"] not in st["routes"]:
            raise KeyError(a.get("id"))
        if any(o["candidate"] == a["id"] and (o["status"] == "requested" or o["status"] == "active" and o["until"] > self.s.clock()) for o in st["overrides"]):
            raise ValueError("this route has an open override: close it first")
        del st["routes"][a["id"]]
        return a["id"], {}


def seed_demo(ws: Workspace) -> None:
    """Two things wait for the AI lead on Saturday morning: an override Theo asked for and a case Jun wrote."""
    ws.apply("theo", "override.request", {"candidate": "v3-small", "reason": "Costs a tenth. Hand-off answers get a person anyway.", "days": 7})
    teams = next(g for g in ws.b["clusters"] if "microsoft" in g["terms"])
    ws.apply("jun", "case.draft", {
        "group": teams["id"], "slice": "integrations", "question": "Does it work with Microsoft Teams?", "context_docs": ["integrations"],
        "must_include": ["Slack"], "must_not_include": ["Teams integration", "connect Microsoft Teams", "Teams is included"], "expect_escalate": False, "critical": False,
        "reference": "No. The app connects to Slack, Google Calendar and HubSpot, and there are no other built-in integrations."})
