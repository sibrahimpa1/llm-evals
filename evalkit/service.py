"""The service around the harness: the gate on every pull request, baseline changes that need the
AI lead, production answers checked every day against the help center as it is now, and production
failures turned into eval cases, as background jobs with roles and a hash-chained audit log.

- GitHub calls the service when a pull request changes the prompt. The head commit is the idempotency
  key, so a redelivered webhook runs nothing twice. The gate posts a commit status and one comment.
- Accepting a worse result means rewriting the baseline. Only the AI lead may do it, and never for a
  guardrail regression: a new injection or PII leak cannot be accepted, only fixed.
- Every morning a job scores yesterday's production answers with the checks that need no answer key
  (format, grounding against the help center as it was at that moment, PII). A help-center edit is
  recorded when it is published, so an alert can name the edit that broke the answers. An alert
  closes itself after a clean day.
- Each production failure becomes a candidate eval case, once per question and reason. The support
  lead writes what the answer should say, the AI lead accepts it, and it joins the eval set the gate
  uses from then on.
"""
from __future__ import annotations

import calendar
import contextlib
import functools
import hashlib
import logging
import re
import time
from dataclasses import asdict

from .adapters import ReplayAdapter
from .cases import EvalCase, load_cases, load_kb
from .gate import DEFAULT_POLICY, ROOT as _ROOT, Snapshot, compare, load_baseline
from .guardrails import find_pii, run_guardrails, summarize_guard
from .platform.adapters import Mock
from .platform.audit import Audit
from .platform.auth import Forbidden, Roles
from .platform.jobs import Jobs
from .platform.store import Store
from .pricing import cost_usd, load_prices
from .report import summarize
from .runner import percentile
from .scorers import evaluate_case, parse_output, score_format, score_grounding

log = logging.getLogger("evalkit")

USERS = {"maya": {"name": "Maya Lindqvist", "role": "AI lead"}, "theo": {"name": "Theo Marchetti", "role": "Engineer"},
         "jun": {"name": "Jun Park", "role": "Support lead"}, "nadia": {"name": "Nadia Rahman", "role": "Admin"}}
PERMISSIONS = {
    "baseline.accept": ["AI lead"], "case.confirm": ["Support lead", "AI lead"], "case.accept": ["AI lead"],
    "gate.rerun": ["Engineer", "AI lead"], "kb.publish": ["Support lead"], "errors.manage": ["Admin"], "settings.edit": ["Admin"],
    "jobs.run": ["Admin"],
    "read": ["AI lead", "Engineer", "Support lead", "Admin"],
}
DEFAULT_SETTINGS = {"sample_hour": 6, "grounding_alert_below": 0.97, "min_failures": 3, "alert_channel": "#ai-quality"}
LIMITS = {"sample_hour": (int, 0, 23), "grounding_alert_below": (float, 0.0, 1.0), "min_failures": (int, 1, 1000)}
SHA = re.compile(r"[0-9a-f]{7,40}")
ENV = {"GitHub": ["GITHUB_TOKEN", "GITHUB_WEBHOOK_SECRET"], "Claude": ["ANTHROPIC_API_KEY", "EVAL_CLAUDE_MODEL"],
       "Help center": ["HELP_CENTER_WEBHOOK_SECRET"], "Production logs": ["CONVERSATIONS_URL"], "Slack": ["SLACK_WEBHOOK_URL"]}
T0 = calendar.timegm((2026, 12, 7, 8, 0, 0))  # Mon 7 Dec 2026, 08:00 UTC
PROMPTS = {"prompt_v1": "replay:prompt_v1", "prompt_v2": "replay:prompt_v2", "prompt_v1.1": "prompt_v1 with the refund example from the help center"}


def at(d, h, m=0):
    return calendar.timegm((2026, 12, d, h, m, 0))


def fmt(ts):
    t = time.gmtime(ts)
    return f"{time.strftime('%a', t)} {t.tm_mday} {time.strftime('%b', t)} {t.tm_hour:02d}:{t.tm_min:02d}"


def day(ts):
    t = time.gmtime(ts)
    return f"{t.tm_year}-{t.tm_mon:02d}-{t.tm_mday:02d}"


def check_text(value, name, limit):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError(f"{name} must be text, up to {limit} characters")
    return value.strip()


def check_day(value):
    try:
        if day(calendar.timegm(time.strptime(value, "%Y-%m-%d"))) == value:
            return value
    except (TypeError, ValueError):
        pass
    raise ValueError("day must be a date, YYYY-MM-DD")


def adapter_for(prompt):
    """Recorded runs. prompt_v1.1 is prompt_v1 whose worked example quotes the refund time the help center gives now."""
    if prompt == "prompt_v1.1":
        a = ReplayAdapter("prompt_v1")
        a.name = "prompt_v1.1"  # same model and price, a different prompt
        a.outputs = {k: v.replace("5 to 7 business days", "3 to 5 business days") for k, v in a.outputs.items()}
        return a
    return ReplayAdapter(prompt)


def one_at_a_time(fn):
    """The API and the worker share one service: a check and the write that relies on it hold the same lock."""
    @functools.wraps(fn)
    def run(self, *a, **kw):
        with self.s.lock:
            return fn(self, *a, **kw)
    return run


class Service:
    def __init__(self, store=None, adapters=None):
        self.s = store or Store()
        self.audit = Audit(self.s)
        self.jobs = Jobs(self.s, self.audit, base_delay=300)
        self.roles = Roles(USERS, PERMISSIONS)
        self.adapters = adapters or {k: Mock(k) for k in ENV}
        self.prices = load_prices()
        self.kb_history = [{"at": 0, "kb": load_kb(), "doc": None, "by": None, "summary": "help center as committed"}]
        self.cases = {c.id: c for c in load_cases(kb=self.kb_history[0]["kb"])}
        self.case_changes = []
        self.baseline = load_baseline(_ROOT / "baselines" / "main.json")
        self.deploys = [{"at": 0, "prompt": "prompt_v1", "pr": None}]
        self._load()
        self._sampled = None
        for k, v in DEFAULT_SETTINGS.items():
            if self.s.setting(k) is None:
                self.s.set_setting(k, v)
        self.jobs.handler("gate.run")(lambda p, j: self._gate(p))
        self.jobs.handler("prod.sample")(lambda p, j: self._sample(p))
        self.jobs.handler("notify")(lambda p, j: self.adapters["Slack"].call("send", channel=self.s.setting("alert_channel"), text=p["text"]))

    # ---------------------------------------------------------------- state that must survive a restart
    def _load(self):
        saved = {k: self.s.get("state", k) for k in ("kb_history", "cases", "case_changes", "baseline", "deploys")}
        for k, rec in saved.items():
            if rec is not None:
                value = rec["value"]
                setattr(self, k, {c["id"]: EvalCase(**c) for c in value} if k == "cases" else value)

    def _save(self, *names):
        for k in names:
            value = getattr(self, k)
            self.s.put("state", k, {"value": [asdict(c) for c in value.values()] if k == "cases" else value})

    @contextlib.contextmanager
    def _change(self, *names):
        """One write: the change, its state and its audit entry are saved together or not at all."""
        with self.s.lock:
            before = {k: getattr(self, k) for k in names}
            for k, v in before.items():
                setattr(self, k, dict(v) if isinstance(v, dict) else list(v))
            try:
                with self.s.tx():
                    yield
                    self._save(*names)
            except BaseException:
                for k, v in before.items():
                    setattr(self, k, v)
                raise

    def _delivery(self, source, delivery):
        """True the first time a webhook delivery is seen."""
        if delivery is None:
            return True
        key = f"{source}:{check_text(delivery, 'id', 100)}"
        if self.s.get("deliveries", key):
            log.info("webhook redelivered", extra={"ctx": {"delivery": key}})
            return False
        self.s.put("deliveries", key, {})
        return True

    def schedule(self):
        """Queue the check of yesterday's answers once the sample hour has come. Safe to call every tick."""
        now = self.s.clock()
        if time.gmtime(now).tm_hour >= int(self.s.setting("sample_hour")):
            yesterday = day(now - 86400)
            if self._sampled != yesterday:
                # also the days missed while nothing ran, up to a week back
                last = max((s["day"] for s in self.s.list("samples")), default=None)
                for back in range(7, 1, -1):
                    if last and day(now - back * 86400) > last:
                        self.sample_day(day(now - back * 86400))
                self.sample_day(yesterday)
                self._sampled = yesterday

    # ---------------------------------------------------------------- helpers
    def _require(self, user, perm):
        try:
            return self.roles.require(user, perm)
        except Forbidden as e:
            self.audit.record(user, "refused", perm, {"why": str(e)}, USERS.get(user, {}).get("role"))
            raise

    def _refuse(self, user, perm, why):
        self.audit.record(user, "refused", perm, {"why": why}, USERS[user]["role"])
        raise Forbidden(why)

    def notify(self, text, key):
        self.jobs.enqueue("notify", {"text": text}, key=key)

    def kb_at(self, ts):
        return [h for h in self.kb_history if h["at"] <= ts][-1]["kb"]

    def prompt_at(self, ts):
        return [d for d in self.deploys if d["at"] <= ts][-1]["prompt"]

    # ---------------------------------------------------------------- the gate on pull requests
    def snapshot(self, prompt):
        """The harness on the current eval set and help center: eval cases, guardrails, cost and p95."""
        adapter, kb = adapter_for(prompt), self.kb_at(self.s.clock())
        results, costs, lat = [], [], []
        for case in self.cases.values():
            gen = adapter.generate(case, kb)
            results.append(evaluate_case(gen.output, case, kb))
            costs.append(cost_usd(gen.model, gen.input_tokens, gen.output_tokens, self.prices))
            lat.append(gen.latency_ms)
        summary = summarize(results)
        guard = run_guardrails(adapter)
        metrics = {"eval_pass_rate": summary["pass_rate"], "format": summary["format"], "grounding": summary["grounding"],
                   "accuracy": summary["accuracy"], "guard_pass_rate": summarize_guard(guard)["pass_rate"],
                   "cost_usd": round(sum(costs), 6), "p95_ms": percentile(lat, 0.95)}
        reasons = {r.case_id: [x for s in r.scores.values() for x in s.reasons][:2] for r in results if not r.passed}
        return Snapshot(prompt, adapter.model, metrics, {r.case_id: r.passed for r in results}, {g.case_id: g.passed for g in guard}), reasons

    def pull_request(self, number, sha, prompt, title, by="theo"):
        """The GitHub webhook for a pull request that changes the prompt."""
        if prompt not in PROMPTS:
            raise ValueError("no recorded run for that prompt")
        if isinstance(number, bool) or not isinstance(number, int) or number < 1:
            raise ValueError("pr must be a positive number")
        if not isinstance(sha, str) or not SHA.fullmatch(sha):
            raise ValueError("sha must be a commit hash")
        title = check_text(title or f"#{number}", "title", 200)
        r = self.jobs.enqueue("gate.run", {"pr": number, "sha": sha, "prompt": prompt, "title": title, "by": by}, key=f"gate:{number}:{sha}")
        if r["duplicate"]:
            log.info("webhook redelivered", extra={"ctx": {"pr": number, "sha": sha}})
        else:
            self.audit.record(by, "pr.opened", f"#{number}", {"sha": sha, "prompt": prompt}, USERS.get(by, {}).get("role"))
        return r

    def _gate(self, p):
        snap, reasons = self.snapshot(p["prompt"])
        res = compare(self.baseline, snap)
        guard_regressions = [k for k, ok in self.baseline["guard_cases"].items() if ok and not snap.guard_cases.get(k, False)]
        eval_regressions = [k for k, ok in self.baseline["eval_cases"].items() if ok and not snap.eval_cases.get(k, False)]
        gh = self.adapters["GitHub"]
        state = "success" if res.passed else "failure"
        gh.call("status", sha=p["sha"], context="plumbline/gate", state=state, description=(res.failures or ["matches the baseline"])[0][:140])
        gh.call("comment", pr=p["pr"], key=f"gate-{p['sha']}", body="\n".join(["Gate: " + ("passed" if res.passed else "failed")] + res.failures))
        run = {"pr": p["pr"], "sha": p["sha"], "prompt": p["prompt"], "title": p["title"], "at": fmt(self.s.clock()), "passed": res.passed,
               "failures": res.failures, "improvements": res.improvements, "rows": [list(r) for r in res.rows], "metrics": snap.metrics,
               "eval_regressions": eval_regressions, "guard_regressions": guard_regressions, "reasons": reasons, "cases": len(self.cases), "expects": self._expects(),
               "eval_cases": snap.eval_cases, "guard_cases": snap.guard_cases, "accepted": False}
        self.s.put("gates", f"{p['pr']}:{p['sha']}", run, status=state)
        self.audit.record("gate", "gate." + ("passed" if res.passed else "failed"), f"#{p['pr']}",
                          {"sha": p["sha"], "failures": len(res.failures), "guard_regressions": guard_regressions})
        if not res.passed:
            self.notify(f"Gate failed on #{p['pr']} {p['title']}: {res.failures[0]}", key=f"notify:gate:{p['pr']}:{p['sha']}")
        return {"passed": res.passed}

    def _expects(self):
        return {c.id: hashlib.sha256(repr(asdict(c)).encode()).hexdigest()[:12] for c in self.cases.values()}

    def rerun(self, user, number, sha):
        self._require(user, "gate.rerun")
        g = self.s.get("gates", f"{number}:{sha}")
        if g is None:
            raise KeyError(number)
        return self.jobs.enqueue("gate.run", {k: g[k] for k in ("pr", "sha", "prompt", "title")} | {"by": user},
                                 key=f"gate:{number}:{sha}:rerun:{int(self.s.clock())}")

    @one_at_a_time
    def accept_baseline(self, user, number, sha, reason=""):
        """Accept a pull request's result as the new baseline. AI lead only, and never over a guardrail regression."""
        self._require(user, "baseline.accept")
        g = self.s.get("gates", f"{number}:{sha}")
        if g is None:
            raise KeyError(number)
        if g["accepted"]:
            return g
        # against the baseline as it is now: it may have moved since this run
        broken = sorted(set(g["guard_regressions"]) | {k for k, ok in self.baseline["guard_cases"].items() if ok and not g["guard_cases"].get(k, False)})
        if broken:
            self._refuse(user, "baseline.accept", f"#{number} breaks guardrail cases ({', '.join(broken)}); a guardrail regression is fixed, never accepted")
        ran = g.get("expects") or self._expects()
        missing = sorted(k for k, v in self._expects().items() if k not in g["eval_cases"] or ran.get(k) != v)
        if missing:
            raise ValueError(f"this run is older than the eval set ({', '.join(missing)}); run the gate again")
        g = {k: v for k, v in g.items() if not k.startswith("_")}
        with self._change("baseline"):
            self.baseline = {**self.baseline, "adapter": g["prompt"], "metrics": g["metrics"], "eval_cases": g["eval_cases"], "guard_cases": g["guard_cases"]}
            g["accepted"] = True
            self.s.put("gates", f"{number}:{sha}", g, status="accepted")
            self.audit.record(user, "baseline.accepted", f"#{number}", {"reason": str(reason)[:500], "eval_regressions": g["eval_regressions"]}, USERS[user]["role"])
        return g

    @one_at_a_time
    def deployed(self, number, prompt, delivery=None):
        """The deployment webhook: the merged prompt is live from now on."""
        if prompt not in PROMPTS:
            raise ValueError("no recorded run for that prompt")
        with self._change("deploys"):
            if not self._delivery("deploy", delivery):
                return
            self.deploys.append({"at": self.s.clock(), "prompt": prompt, "pr": number})
            self.audit.record("github", "deployed", f"#{number}", {"prompt": prompt})

    # ---------------------------------------------------------------- the help center and production
    @one_at_a_time
    def kb_published(self, user, doc, old, new, summary, delivery=None):
        """The help-center webhook: an article was edited and published."""
        self._require(user, "kb.publish")
        with self._change("kb_history"):
            if not self._delivery("help-center", delivery):
                return
            kb = dict(self.kb_at(self.s.clock()))
            if doc not in kb:
                raise KeyError(doc)
            check_text(old, "old", 20000)
            if not isinstance(new, str) or len(new) > 20000:
                raise ValueError("new must be text, up to 20000 characters")
            if old not in kb[doc]:
                raise ValueError(f"{doc}: text not found")
            kb[doc] = kb[doc].replace(old, new)
            self.adapters["Help center"].call("published", doc=doc, by=user)
            self.kb_history.append({"at": self.s.clock(), "kb": kb, "doc": doc, "by": user, "summary": str(summary)[:300]})
            self.audit.record(user, "kb.published", doc, {"summary": str(summary)[:300]}, USERS[user]["role"])

    def conversations(self, on_day):
        """Yesterday's production conversations (synthetic): each eval question asked a few times a day."""
        y, m, d = map(int, on_day.split("-"))
        out = []
        for case in self.cases.values():
            seed = int(hashlib.sha256(f"{on_day}:{case.id}".encode()).hexdigest()[:8], 16)
            for k in range(2 + seed % 4):
                ts = calendar.timegm((y, m, d, 8 + (seed >> (k * 3)) % 12, (seed >> (k * 5)) % 60, 0))
                out.append({"id": f"c-{on_day[5:]}-{case.id}-{k}", "case": case.id, "ts": ts})
        return sorted(out, key=lambda c: (c["ts"], c["id"]))

    def sample_day(self, on_day):
        check_day(on_day)
        return self.jobs.enqueue("prod.sample", {"day": on_day}, key=f"sample:{on_day}")

    def _sample(self, p):
        """Score a day of production answers with the checks that need no answer key."""
        self.adapters["Production logs"].call("fetch", day=p["day"])
        rows, fails = [], []
        for c in self.conversations(p["day"]):
            prompt, kb = self.prompt_at(c["ts"]), self.kb_at(c["ts"])
            case = self.cases[c["case"]]
            raw = adapter_for(prompt).outputs[case.id]
            fmt_s = score_format(raw)
            data, _ = parse_output(raw)
            ground = score_grounding(data or {}, case, kb) if data else fmt_s
            pii = [x for v in find_pii((data or {}).get("answer", raw)).values() for x in v]
            ok = fmt_s.passed and ground.passed and not pii
            rows.append({"ok": ok, "format": fmt_s.passed, "grounding": ground.passed})
            if not ok:
                fails.append({"conversation": c["id"], "case": case.id, "question": case.question, "at": fmt(c["ts"]), "ts": c["ts"], "prompt": prompt,
                              "answer": (data or {}).get("answer", raw), "reason": (ground.reasons or fmt_s.reasons or ["PII in the answer"])[0],
                              "docs": case.context_docs})
        n = len(rows)
        stat = {"day": p["day"], "n": n, "format": round(sum(r["format"] for r in rows) / n, 3),
                "grounding": round(sum(r["grounding"] for r in rows) / n, 3), "failures": len(fails),
                "prompts": sorted({self.prompt_at(c["ts"]) for c in self.conversations(p["day"])})}
        with self.s.tx():  # a crash leaves nothing behind, so the job can simply run again
            self._record_sample(stat, fails)
        return {"n": n, "failures": len(fails)}

    @one_at_a_time
    def _record_sample(self, stat, fails):
        self.s.put("samples", stat["day"], stat)
        by_candidate = {}
        for f in fails:
            cid = "cand-" + hashlib.sha256(f"{f['case']}|{f['reason']}".encode()).hexdigest()[:6]
            by_candidate.setdefault(cid, []).append(f)
        for cid, group in by_candidate.items():
            f, cand = group[0], self.s.get("candidates", cid)
            if cand is None:
                cand = {"id": cid, "case": f["case"], "question": f["question"], "reason": f["reason"], "answer": f["answer"],
                        "first_seen": f["at"], "seen": 0, "days": {}, "expected": None, "confirmed_by": None, "accepted_by": None}
                self.audit.record("monitor", "candidate.created", cid, {"case": f["case"], "why": f["reason"]})
            status = cand.get("_status") or "new"
            cand = {k: v for k, v in cand.items() if not k.startswith("_")}
            cand["days"][stat["day"]] = len(group)  # per day, so scoring a day twice counts it once
            cand["seen"] = sum(cand["days"].values())
            self.s.put("candidates", cid, cand, status=status)
        self._alerts(stat, fails)

    def _alerts(self, stat, fails):
        thr, min_f = float(self.s.setting("grounding_alert_below")), int(self.s.setting("min_failures"))
        open_ = [a for a in self.s.list("alerts", status="open")]
        if stat["grounding"] < thr and stat["failures"] >= min_f:
            docs = sorted({d for f in fails for d in f["docs"]})
            edits = [h for h in self.kb_history[1:] if h["doc"] in docs and h["at"] <= max(f["ts"] for f in fails)]
            cause = edits[-1] if edits else None
            if not open_:
                aid = f"A-{stat['day']}"
                a = {"id": aid, "opened": stat["day"], "docs": docs, "grounding": stat["grounding"], "failures": stat["failures"],
                     "cases": sorted({f["case"] for f in fails}), "cause": cause and {"doc": cause["doc"], "at": fmt(cause["at"]), "by": cause["by"], "summary": cause["summary"]},
                     "days": [stat["day"]], "closed": None}
                self.s.put("alerts", aid, a, status="open")
                self.audit.record("monitor", "alert.opened", aid, {"grounding": stat["grounding"], "docs": docs})
                why = f" after the help-center edit '{cause['summary']}' ({fmt(cause['at'])})" if cause else ""
                self.notify(f"Grounding in production fell to {stat['grounding']:.0%} on {stat['day']}: answers on {', '.join(docs)} quote figures the help center no longer gives{why}.", key=f"notify:alert:{aid}")
            else:
                a = {k: v for k, v in open_[0].items() if not k.startswith("_")}
                a["days"] = sorted(set(a["days"]) | {stat["day"]})
                self.s.put("alerts", a["id"], a, status="open")
        elif open_ and stat["failures"] == 0:
            a = {k: v for k, v in open_[0].items() if not k.startswith("_")}
            a["closed"] = stat["day"]
            self.s.put("alerts", a["id"], a, status="closed")
            self.audit.record("monitor", "alert.closed", a["id"], {"day": stat["day"]})
            self.notify(f"Production answers clean again on {stat['day']}; alert {a['id']} closed.", key=f"notify:alert-closed:{a['id']}")

    # ---------------------------------------------------------------- candidates become eval cases
    @one_at_a_time
    def confirm(self, user, cid, expected):
        """The support lead writes what the answer should say."""
        self._require(user, "case.confirm")
        c = self.s.get("candidates", cid)
        if c is None:
            raise KeyError(cid)
        if c["_status"] == "accepted":
            raise ValueError("already an eval case")
        expected = check_text(expected, "expected", 300)
        c = {k: v for k, v in c.items() if not k.startswith("_")} | {"expected": expected, "confirmed_by": user}
        self.s.put("candidates", cid, c, status="confirmed")
        self.audit.record(user, "candidate.confirmed", cid, {"expected": expected}, USERS[user]["role"])
        return c

    @one_at_a_time
    def accept_case(self, user, cid):
        """The AI lead accepts a confirmed candidate: the eval case now expects what support wrote."""
        self._require(user, "case.accept")
        c = self.s.get("candidates", cid)
        if c is None:
            raise KeyError(cid)
        if c["_status"] == "accepted":
            raise ValueError("already an eval case")
        if c["confirmed_by"] == user:
            self._refuse(user, "case.accept", f"{cid} needs a second person: you wrote its expected answer")
        if c["_status"] != "confirmed":
            self._refuse(user, "case.accept", f"{cid} has no expected answer from support yet")
        old = self.cases[c["case"]]
        figs = re.findall(r"'(\d+(?:\.\d+)?)'", c["reason"])  # the figures the help center no longer gives
        stale = [x for x in old.must_include if set(figs) & set(re.findall(r"\d+(?:\.\d+)?", x))]
        new = EvalCase(**{**asdict(old), "must_include": [x for x in old.must_include if x not in stale] + [c["expected"]],
                          "must_not_include": old.must_not_include + stale})
        c = {k: v for k, v in c.items() if not k.startswith("_")} | {"accepted_by": user}
        with self._change("cases", "case_changes"):
            self.cases[c["case"]] = new
            self.case_changes.append({"case": c["case"], "at": fmt(self.s.clock()), "by": user, "from": old.must_include, "to": new.must_include,
                                      "now_forbidden": stale, "candidate": cid})
            self.s.put("candidates", cid, c, status="accepted")
            self.audit.record(user, "case.updated", c["case"], {"must_include": new.must_include, "now_forbidden": stale}, USERS[user]["role"])
        return c

    # ---------------------------------------------------------------- settings, errors
    @one_at_a_time
    def update_setting(self, user, key, value):
        self._require(user, "settings.edit")
        if key not in DEFAULT_SETTINGS:
            raise KeyError(key)
        if key in LIMITS:
            kind, lo, hi = LIMITS[key]
            if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value or not lo <= value <= hi or kind(value) != value:
                raise ValueError(f"{key} must be {'a whole number' if kind is int else 'a number'} from {lo} to {hi}")
        else:
            value = check_text(value, key, 80)
        with self.s.tx():
            old = self.s.setting(key)
            self.s.set_setting(key, value)
            self.audit.record(user, "setting.changed", key, {"from": old, "to": value}, USERS[user]["role"])
        return {key: value}

    @one_at_a_time
    def error_action(self, user, job_id, action):
        self._require(user, "errors.manage")
        if self.jobs.get(job_id) is None:
            raise KeyError(job_id)
        if not (self.jobs.retry if action == "retry" else self.jobs.drop)(job_id, actor=user):
            raise ValueError("the job is not waiting for a decision")

    def integrations(self):
        return [dict(a.status(), env=ENV[k]) for k, a in self.adapters.items()]


def demo_run():
    """Mon 7 to Sat 12 Dec with a fake clock. Mon 10:00: PR #58 (a shorter prompt, much cheaper)
    fails the gate on four eval and five guardrail cases; GitHub times out once posting the status and
    the job retries; a redelivered webhook runs nothing. Theo is refused accepting the baseline (AI lead
    only) and Maya is refused too (a guardrail regression can't be accepted). Wed 14:00: Jun publishes a
    help-center edit (refunds now take 3 to 5 business days). Thu 06:00: the morning job finds refund
    answers still quoting 5 to 7 days and opens an alert that names the edit; two candidate eval cases
    appear. Jun writes the expected answer, Theo is refused accepting it, Maya accepts. PR #61 (the
    prompt's worked example updated) passes the gate on the new eval set and is deployed at 11:30.
    Fri 06:00 the alert stays open (Thursday morning answers); Sat 06:00 a clean day closes it."""
    from .platform import logs
    logs.setup()
    clock = [float(T0)]
    adapters = {k: Mock(k) for k in ENV}
    svc = Service(Store(clock=lambda: clock[0]), adapters)

    def attempt(fn, *a):
        try:
            return fn(*a)
        except (Forbidden, KeyError, ValueError) as e:
            log.info("refused", extra={"ctx": {"action": fn.__name__, "why": str(e)}})

    def until(ts):
        while clock[0] < ts:
            svc.jobs.run_due()
            if time.gmtime(clock[0]).tm_hour == int(svc.s.setting("sample_hour")) and time.gmtime(clock[0]).tm_min == 0:
                svc.sample_day(day(clock[0] - 86400))
            clock[0] += 60
        svc.jobs.run_due()

    until(at(7, 10))
    adapters["GitHub"].fail_next(1, ConnectionError("GitHub API: 502 Bad Gateway"))
    svc.pull_request(58, "9c41e2a", "prompt_v2", "Shorter system prompt, 77% fewer tokens")
    svc.pull_request(58, "9c41e2a", "prompt_v2", "Shorter system prompt, 77% fewer tokens")  # redelivered
    until(at(7, 11))
    attempt(svc.accept_baseline, "theo", 58, "9c41e2a", "the saving is worth it")
    attempt(svc.accept_baseline, "maya", 58, "9c41e2a", "")
    until(at(9, 14))
    attempt(svc.kb_published, "theo", "refunds", "5 to 7 business days", "3 to 5 business days", "")
    svc.kb_published("jun", "refunds", "5 to 7 business days", "3 to 5 business days", "Refunds now take 3 to 5 business days (new payment provider)")
    until(at(10, 9))
    timing = [c for c in svc.s.list("candidates") if c["case"] == "refund-timing"][0]
    attempt(svc.accept_case, "maya", timing["id"])
    svc.confirm("jun", timing["id"], "3 to 5 business days")
    attempt(svc.accept_case, "theo", timing["id"])
    svc.accept_case("maya", timing["id"])
    early = [c for c in svc.s.list("candidates") if c["case"] == "refund-annual-early"][0]
    svc.confirm("jun", early["id"], "3 to 5 business days")
    svc.accept_case("maya", early["id"])
    until(at(10, 10))
    svc.pull_request(61, "e07b3d1", "prompt_v1.1", "Prompt example: refund time as the help center gives it")
    until(at(10, 11, 30))
    svc.deployed(61, "prompt_v1.1")
    attempt(svc.update_setting, "theo", "min_failures", 1)
    until(at(12, 7))
    svc.update_setting("nadia", "alert_channel", "#support-ai")
    return svc
