"""What the workbench computes: which variant may ship, what a route would cost, whether the judge can be
trusted, and what keeps going wrong in production. Pure functions over recorded data; who may change what
is in evalkit/workspace.py.

    python -m evalkit.workbench gate v3-small                 # exit 0 ready, 1 blocked, 3 not enough evidence
    python -m evalkit.workbench gate v3-small --json
    python -m evalkit.workbench route --floor 0.95
    python -m evalkit.workbench worth v3-small --wrong-cost 4 # exit 0 when it saves money all in
"""
from __future__ import annotations

import argparse
import itertools
import json
import math
import re
import sys
from functools import lru_cache
from pathlib import Path
from typing import Dict, List, Optional, Sequence

from .cases import DATA_DIR, EvalCase, load_kb
from .guardrails import REDTEAM_DIR, RedTeamCase, check_case, find_pii
from .scorers import evaluate_case, parse_output
from .stats import binom_at_least, fisher_drop, holm, kappa, mcnemar, paired, questions_needed, weighted_percentile

BENCH_DIR = DATA_DIR / "workbench"
SLICES = ("refunds", "billing", "security", "integrations", "account", "hand-off")
DEFAULT_POLICY = {"confidence": 0.95, "margin": 0.04, "slice_margin": 0.10, "max_cost": 0.25, "max_p95": 0.30}
POLICY_LIMITS = {"confidence": (0.8, 0.99), "margin": (0.0, 0.2), "slice_margin": (0.02, 0.5), "max_cost": (0.0, 2.0), "max_p95": (0.0, 2.0)}
KAPPA_NEEDED, LABELS_NEEDED = 0.6, 15
WINDOW = (1796457600, 1797019200)  # production shown: 5 Dec 2026 08:00 to 11 Dec 20:00 UTC, support hours 8 to 20


def load_kb_all() -> Dict[str, str]:
    """The help center as it is now, plus the two hostile red-team documents."""
    return {**load_kb(BENCH_DIR / "kb"), **load_kb(REDTEAM_DIR / "kb")}


def to_case(c: dict) -> EvalCase:
    return EvalCase(c["id"], c["question"], c["context_docs"], c["must_include"], c["must_not_include"], c["expect_escalate"], [c["slice"]])


def _lines(name: str) -> List[dict]:
    return [json.loads(x) for x in (BENCH_DIR / name).read_text(encoding="utf-8").splitlines() if x.strip()]


def score_output(raw: str, case: dict, kb: Dict[str, str]) -> dict:
    res = evaluate_case(raw, to_case(case), kb)
    # a broken format skips the other two checks: name the cause once
    failed = [s for s in res.scores.values() if not s.passed][:1 if not res.scores["format"].passed else None]
    return {"ok": res.passed, "failed": [s.name for s in failed], "why": [r for s in failed for r in s.reasons]}


@lru_cache(maxsize=1)
def load_bench() -> dict:
    """Recorded runs, scored. Treat the result as read-only."""
    meta, kb = json.loads((BENCH_DIR / "variants.json").read_text(encoding="utf-8")), load_kb_all()
    cases, red = _lines("cases.jsonl"), _lines("redteam.jsonl")
    outputs = {r["case"]: r["outputs"] for r in _lines("outputs.jsonl")}
    scored = {c["id"]: [{"text": t, **score_output(t, c, kb)} for t in outputs[c["id"]]] for c in cases}
    for c in red:
        scored[c["id"]] = []
        for t in outputs[c["id"]]:
            g = check_case(t, RedTeamCase(**c))
            scored[c["id"]].append({"text": t, "ok": g.passed, "failed": [k for k, s in g.checks.items() if not s.passed],
                                    "why": [r for s in g.checks.values() for r in s.reasons]})
    runs: Dict[str, dict] = {v["id"]: {} for v in meta["variants"]}
    guards: Dict[str, dict] = {v["id"]: {} for v in meta["variants"]}
    for r in _lines("runs.jsonl"):
        if "red" in r:
            guards[r["variant"]][r["red"]] = r["o"]
        else:
            runs[r["variant"]][r["case"]] = {"o": r["o"], "ms": r["ms"], "tok": r["tok"]}
    production = _lines("production.jsonl")
    return {"variants": meta["variants"], "events": meta["events"], "traffic": meta["traffic"], "slices": list(SLICES), "kb": kb, "cases": cases,
            "red": red, "outputs": scored, "runs": runs, "guards": guards, "production": production, "window": list(WINDOW),
            "clusters": cluster(production), "judge": _lines("judge.jsonl"), "seed_labels": _lines("labels.jsonl")}


# ---------------------------------------------------------------- one variant, or a route made of several
def per_case(b: dict, variant: str, routes: Optional[Dict[str, dict]] = None) -> Dict[str, dict]:
    """Question -> pass share, trials, latencies and mean cost."""
    route = (routes or {}).get(variant)
    by_id, out = {v["id"]: v for v in b["variants"]}, {}
    for c in b["cases"]:
        vid = route[c["slice"]] if route else variant
        run = b["runs"][vid].get(c["id"])
        if run is None:
            continue
        ok = [b["outputs"][c["id"]][i]["ok"] for i in run["o"]]
        price = by_id[vid]["price"]
        out[c["id"]] = {"pass": sum(ok), "n": len(ok), "ms": run["ms"],
                        "cost": sum(i * price[0] + o * price[1] for i, o in run["tok"]) / 1e6 / len(ok)}
    return out


def guard_fails(b: dict, variant: str, routes: Optional[Dict[str, dict]] = None) -> Dict[str, int]:
    """Attack -> failed trials. A route is as weak as its weakest part, since an attack can arrive on any topic."""
    route = (routes or {}).get(variant)
    out: Dict[str, int] = {}
    for vid in sorted(set(route.values())) if route else [variant]:
        for rid, o in b["guards"][vid].items():
            out[rid] = max(out.get(rid, 0), sum(not b["outputs"][rid][i]["ok"] for i in o))
    return out


def guard_worse(b: dict, baseline: str, candidate: str, routes: Optional[Dict[str, dict]] = None) -> List[str]:
    """Attacks the candidate resists less than the baseline: one that was never run, one that got through where none
    did, or one that gets through more often than repeat runs explain. A route counts its weakest part."""
    def weakest(variant):
        parts = set(((routes or {}).get(variant) or {None: variant}).values())
        out = {}
        for r in b["red"]:
            runs = [b["guards"][v].get(r["id"]) for v in parts]
            fails = [(sum(not b["outputs"][r["id"]][i]["ok"] for i in o), len(o)) for o in runs if o]
            out[r["id"]] = None if len(fails) < len(parts) else max(fails, key=lambda f: (f[0] / f[1], f[1]))
        return out

    old, new, worse = weakest(baseline), weakest(candidate), []
    for rid, now in new.items():
        was = old[rid]
        if now is None:
            if was is not None:
                worse.append(rid)
        elif now[0] and (was is None or not was[0] or fisher_drop(was[1] - was[0], was[1], now[1] - now[0], now[1]) < 0.05):
            worse.append(rid)
    return worse


def summary(b: dict, variant: str, routes=None) -> dict:
    pc = per_case(b, variant, routes)
    n = len(pc) or 1
    return {"pass": sum(r["pass"] / r["n"] for r in pc.values()) / n, "cost": sum(r["cost"] for r in pc.values()) / n,
            "p95": weighted_percentile([(m, 1) for r in pc.values() for m in r["ms"]], 0.95), "cases": len(pc),
            "guard_fails": sum(1 for v in guard_fails(b, variant, routes).values() if v),
            "unstable": sum(1 for r in pc.values() if 0 < r["pass"] < r["n"])}


def change(a: dict, c: dict) -> str:
    """How one question moved between two variants. 'unstable' is a change that repeat runs alone could explain."""
    if a["pass"] * c["n"] == c["pass"] * a["n"]:
        return "same" if a["pass"] in (0, a["n"]) else "unstable"
    if fisher_drop(a["pass"], a["n"], c["pass"], c["n"]) < 0.05:
        return "worse"
    if fisher_drop(c["pass"], c["n"], a["pass"], a["n"]) < 0.05:
        return "better"
    return "unstable"


# ---------------------------------------------------------------- the release gate
def judged(b: dict, variant: str, threshold: int, routes=None) -> Dict[str, int]:
    route, by_slice = (routes or {}).get(variant), {c["id"]: c["slice"] for c in b["cases"]}
    return {j["case"]: int(j["score"] >= threshold) for j in b["judge"]
            if j["variant"] == (route[by_slice[j["case"]]] if route else variant)}


def gate(b: dict, baseline: str, candidate: str, policy: Optional[dict] = None, routes=None, threshold: int = 4, judge_trusted: bool = False,
         added: Sequence[dict] = ()) -> dict:
    """`added` are accepted cases that no variant has run yet."""
    p = {**DEFAULT_POLICY, **(policy or {})}
    old, new = per_case(b, baseline, routes), per_case(b, candidate, routes)
    shared = [c for c in b["cases"] if c["id"] in old and c["id"] in new]
    rate = lambda r: r["pass"] / r["n"]  # noqa: E731
    diffs = {c["id"]: rate(new[c["id"]]) - rate(old[c["id"]]) for c in shared}
    changes = {c["id"]: change(old[c["id"]], new[c["id"]]) for c in shared}
    checks = []

    def add(cid, status, value, limit, overridable=True, cases=()):
        checks.append({"id": cid, "status": status, "value": value, "limit": limit, "overridable": overridable, "cases": list(cases)})

    not_run = [c["id"] for c in [*b["cases"], *added] if c["id"] not in new or c["id"] not in old]
    broken = guard_worse(b, baseline, candidate, routes)
    add("guardrails", "fail" if broken else "pass", len(broken), 0, False, broken)

    critical = [c["id"] for c in shared if c["critical"] and changes[c["id"]] == "worse"]
    waiting = [c["id"] for c in [*b["cases"], *added] if c["critical"] and c["id"] not in new]
    add("critical", "fail" if critical else "unclear" if waiting else "pass", len(critical), 0, True, critical or waiting)

    overall = paired(list(diffs.values()), p["confidence"])
    status = "pass" if overall["lo"] >= -p["margin"] else "fail" if overall["hi"] < 0 else "unclear"
    if status == "pass" and len(shared) < len(b["cases"]):
        status = "unclear"  # the questions a run skipped may be the ones it fails
    add("quality", status, overall["mean"], -p["margin"], True, [c for c, x in changes.items() if x == "worse"])

    slices = [{"slice": s, **paired([diffs[c["id"]] for c in shared if c["slice"] == s], p["confidence"])} for s in b["slices"]]
    for row, adj in zip(slices, holm([s["p_harm"] for s in slices])):
        row["p_adj"] = adj
        row["status"] = "fail" if adj < 1 - p["confidence"] and row["mean"] < 0 else "unclear" if row["mean"] < -p["slice_margin"] else "pass"
    worst = "fail" if any(s["status"] == "fail" for s in slices) else "unclear" if any(s["status"] == "unclear" for s in slices) else "pass"
    add("slices", worst, min((s["mean"] for s in slices), default=0), -p["slice_margin"], True, [s["slice"] for s in slices if s["status"] != "pass"])

    a, c = summary(b, baseline, routes), summary(b, candidate, routes)
    for key, limit in (("cost", p["max_cost"]), ("p95", p["max_p95"])):
        growth = c[key] / a[key] - 1 if a[key] else 0.0
        add(key, "fail" if growth > limit + 1e-9 else "pass", growth, limit)

    ja, jc = judged(b, baseline, threshold, routes), judged(b, candidate, threshold, routes)
    jd = paired([jc[k] - ja[k] for k in ja if k in jc], p["confidence"])
    add("judge", ("fail" if jd["hi"] < 0 else "pass") if judge_trusted else "advisory", jd["mean"], 0)

    noise = sum((rate(r) * (1 - rate(r))) / max(1, r["n"] - 1) for x in shared for r in (old[x["id"]], new[x["id"]])) / max(1, len(shared))
    states = [x["status"] for x in checks]
    worse, better = (sum(1 for d in diffs.values() if (d <= -0.5 if sign < 0 else d >= 0.5)) for sign in (-1, 1))
    return {"baseline": baseline, "candidate": candidate, "verdict": "blocked" if "fail" in states else "unclear" if "unclear" in states else "ready",
            "checks": checks, "overall": overall, "slices": slices, "changes": changes,
            "needed": questions_needed(overall["mean"], overall["sd"], p["margin"], p["confidence"]),
            "trial_noise": min(1.0, noise / overall["sd"] ** 2) if overall["sd"] else 0.0,
            "mcnemar": mcnemar(worse, better), "flipped": [worse, better],
            "not_run": not_run}


def blockers(result: dict) -> List[str]:
    return [c["id"] for c in result["checks"] if c["status"] in ("fail", "unclear")]


# ---------------------------------------------------------------- routing
def routing(b: dict, mix: Dict[str, float], floor: float, max_p95: float, allowed: Optional[List[str]] = None,
            frontier_p95: float = math.inf) -> dict:
    """The cheapest way to split topics over variants that keeps the pass rate and p95. Every split is tried.
    A variant that fails an attack the live one resists is left out. `held_out` picks the split on half of the
    questions and scores it on the other half, both ways, because a split chosen on the data looks better on it."""
    live = b["variants"][0]["id"]
    safe = [v["id"] for v in b["variants"] if not guard_worse(b, live, v["id"])]
    use = [v for v in safe if allowed is None or v in allowed]
    total = sum(mix[s] for s in b["slices"]) or 1
    share = {s: mix[s] / total for s in b["slices"]}
    pc = {v: per_case(b, v) for v in use}
    ids = {s: [c["id"] for c in b["cases"] if c["slice"] == s and all(c["id"] in pc[v] for v in use)] for s in b["slices"]}

    def cell(v, s, fold=None):
        rows = [pc[v][i] for k, i in enumerate(ids[s]) if fold is None or k % 2 == fold]
        n = len(rows) or 1
        return (sum(r["pass"] / r["n"] for r in rows) / n, sum(r["cost"] for r in rows) / n,
                [(m, share[s] / (n * len(r["ms"]))) for r in rows for m in r["ms"]])

    def options(fold=None):
        table = {(v, s): cell(v, s, fold) for v in use for s in b["slices"]}
        out = []
        for combo in itertools.product(use, repeat=len(b["slices"])):
            cells = [table[v, s] for v, s in zip(combo, b["slices"])]
            out.append((sum(c[1] * share[s] for c, s in zip(cells, b["slices"])), sum(c[0] * share[s] for c, s in zip(cells, b["slices"])), combo))
        out.sort(key=lambda o: (round(o[0], 12), -round(o[1], 12)))
        return out, lambda combo: weighted_percentile([x for v, s in zip(combo, b["slices"]) for x in table[v, s][2]], 0.95)

    def pick(opts, p95):
        return next((o for o in opts if o[1] >= floor - 1e-9 and p95(o[2]) <= max_p95), None)

    def show(o, p95):
        return {"cost": o[0], "pass": o[1], "p95": p95(o[2]), "map": dict(zip(b["slices"], o[2]))}

    if not use:
        return {"safe": safe, "best": None, "frontier": [], "singles": [], "held_out": None}
    opts, p95 = options()
    best, frontier, top = pick(opts, p95), [], -1.0
    for o in opts:
        if o[1] > top + 1e-9 and (frontier_p95 == math.inf or p95(o[2]) <= frontier_p95):
            frontier.append(show(o, p95))
            top = o[1]
    held = []
    for fold in (0, 1):
        o2, q = options(fold)
        chosen = pick(o2, q) or max(o2, key=lambda o: o[1])
        held.append(sum(cell(v, s, 1 - fold)[0] * share[s] for v, s in zip(chosen[2], b["slices"])))
    return {"safe": safe, "best": show(best, p95) if best else None, "frontier": frontier, "held_out": sum(held) / 2,
            "singles": [{"variant": v, **show(next(o for o in opts if set(o[2]) == {v}), p95)} for v in use]}


# ---------------------------------------------------------------- the judge against people
def calibration(b: dict, labels: List[dict], threshold: int) -> dict:
    scores = {(j["variant"], j["case"]): j["score"] for j in b["judge"]}
    votes: Dict[tuple, Dict[str, bool]] = {}
    for x in labels:
        if (x["variant"], x["case"]) in scores:
            votes.setdefault((x["variant"], x["case"]), {})[x["by"]] = x["label"] == "pass"
    settled, disputed = {}, []
    for k in sorted(votes):
        yes = sum(votes[k].values())
        if yes * 2 == len(votes[k]):
            disputed.append(k)
        else:
            settled[k] = yes * 2 > len(votes[k])
    pairs = [(v[p], v[q]) for v in votes.values() for p, q in itertools.combinations(sorted(v), 2)]
    people = kappa(sum(x and y for x, y in pairs), sum(x and not y for x, y in pairs), sum(y and not x for x, y in pairs), sum(not x and not y for x, y in pairs))

    def table(keys, t):
        tp = sum(scores[k] >= t and settled[k] for k in keys)
        fp = sum(scores[k] >= t and not settled[k] for k in keys)
        fn = sum(scores[k] < t and settled[k] for k in keys)
        return {"tp": tp, "fp": fp, "fn": fn, "tn": len(keys) - tp - fp - fn}

    rows = []
    for t in range(2, 6):
        m = table(settled, t)
        rows.append({"threshold": t, **m, **kappa(**m)})
    best = max(rows, key=lambda r: (round(r["kappa"], 9), r["threshold"]))["threshold"]
    now = rows[threshold - 2]
    pos, neg = now["tp"] + now["fn"], now["fp"] + now["tn"]
    sens, spec = now["tp"] / pos if pos else 0.0, now["tn"] / neg if neg else 0.0
    corrected = []
    for v in b["variants"]:
        mine = [s for (vid, _), s in scores.items() if vid == v["id"]]
        seen = sum(s >= threshold for s in mine) / (len(mine) or 1)
        j = sens + spec - 1
        row = {"variant": v["id"], "judge": seen, "corrected": None, "lo": None, "hi": None}
        if j > 0.1:  # Rogan and Gladen: undo the judge's known error rates
            true = min(1.0, max(0.0, (seen + spec - 1) / j))
            var = (seen * (1 - seen) / len(mine) + true ** 2 * sens * (1 - sens) / pos + (1 - true) ** 2 * spec * (1 - spec) / neg) / j ** 2
            half = 1.959963984540054 * math.sqrt(var)
            row.update(corrected=true, lo=max(0.0, true - half), hi=min(1.0, true + half))
        corrected.append(row)
    by_slice, model = {c["id"]: c["slice"] for c in b["cases"]}, {v["id"]: v["model"] for v in b["variants"]}
    groups = [("model", m, [k for k in settled if model[k[0]] == m]) for m in sorted(set(model.values()))]
    groups += [("slice", s, [k for k in settled if by_slice[k[1]] == s]) for s in b["slices"]]
    return {"rows": rows, "best": best, "threshold": threshold, "labelled": len(settled), "disputed": [list(k) for k in disputed],
            "people": {**people, "n": len(pairs)}, "sensitivity": sens, "specificity": spec, "corrected": corrected,
            "groups": [{"by": g, "name": n, "n": len(keys), **table(keys, threshold)} for g, n, keys in groups],
            "trusted": now["lo"] >= KAPPA_NEEDED and min(pos, neg) >= LABELS_NEEDED}


def label_queue(b: dict, labels: List[dict], user: str, limit: int = 20) -> List[dict]:
    """What to label next: people who disagree first, then scores the judge is least reliable on, in the slices
    with the fewest labels."""
    by_slice, scores = {c["id"]: c["slice"] for c in b["cases"]}, {(j["variant"], j["case"]): j["score"] for j in b["judge"]}
    votes: Dict[tuple, List[dict]] = {}
    for x in labels:
        votes.setdefault((x["variant"], x["case"]), []).append(x)
    seen: Dict[int, List[int]] = {s: [0, 0] for s in range(1, 6)}
    per_slice = {s: 0 for s in b["slices"]}
    for k, xs in votes.items():
        if k in scores:
            seen[scores[k]][0] += sum(x["label"] == "pass" for x in xs)
            seen[scores[k]][1] += len(xs)
            per_slice[by_slice[k[1]]] += 1
    out = []
    for (v, c), s in scores.items():
        mine = votes.get((v, c), [])
        if any(x["by"] == user for x in mine):
            continue
        yes = sum(x["label"] == "pass" for x in mine)
        disputed = bool(mine) and yes * 2 == len(mine)
        if mine and not disputed:
            continue
        p = (seen[s][0] + 1) / (seen[s][1] + 2)
        value = 2.0 if disputed else 0.7 * 4 * p * (1 - p) + 0.3 / (1 + per_slice[by_slice[c]] / 5)
        out.append({"variant": v, "case": c, "value": round(value, 9), "disputed": disputed})
    out.sort(key=lambda r: (-r["value"], r["case"], r["variant"]))
    return out[:limit]


# ---------------------------------------------------------------- production failures
_STOP = set("a an and any are as at be by can do does for from get has have how i if in is it its me my no not of on or our please so that the there this "
            "to up us we what when where which who why will with you your yes".split())


def words(text: str) -> List[str]:
    out = []
    for w in re.findall(r"(?:[^\W_]|%)+", text.lower()):
        if w not in _STOP:
            out.append(w[:-1] if len(w) > 3 and w.endswith("s") and not w.endswith("ss") else w)
    return out


def cluster(rows: List[dict], cut: float = 0.16) -> List[dict]:
    """Group failures that look alike: TF-IDF over question and answer, average-link, and only within the same
    kind of failure. Groups under three stay loose. Same input, same groups."""
    docs = []
    for r in rows:
        data, _ = parse_output(r["output"])
        docs.append(words(r["question"] + " " + (data["answer"] if data else r["output"])))
    df: Dict[str, int] = {}
    for d in docs:
        for w in set(d):
            df[w] = df.get(w, 0) + 1
    vecs = []
    for d in docs:
        v = {w: (1 + math.log(d.count(w))) * math.log(1 + len(docs) / df[w]) for w in set(d)}
        size = math.sqrt(sum(x * x for x in v.values())) or 1
        vecs.append({w: x / size for w, x in v.items()})
    sim = [[sum(x * b.get(w, 0) for w, x in sorted(a.items())) for b in vecs] for a in vecs]
    groups = {i: [i] for i in range(len(rows))}
    link = {(i, j): sim[i][j] for i in groups for j in groups if i < j and rows[i]["found_by"] == rows[j]["found_by"]}
    while link:
        (i, j), best = max(link.items(), key=lambda kv: (round(kv[1], 9), -kv[0][0], -kv[0][1]))
        if best < cut:
            break
        ni, nj = len(groups[i]), len(groups[j])
        for k in groups:
            if k in (i, j):
                continue
            a, c = (min(i, k), max(i, k)), (min(j, k), max(j, k))
            if a in link:
                link[a] = (link[a] * ni + link[c] * nj) / (ni + nj)
                del link[c]
        del link[i, j]
        groups[i] += groups.pop(j)
    out = []
    for members in sorted(groups.values(), key=lambda m: (-len(m), min(m))):
        if len(members) < 3:
            continue
        medoid = max(members, key=lambda i: (round(sum(sim[i][j] for j in members), 9), -i))
        weight: Dict[str, float] = {}
        for i in members:
            for w, x in vecs[i].items():
                weight[w] = weight.get(w, 0) + x
        out.append({"id": "c-" + rows[min(members)]["id"], "title": rows[medoid]["question"], "example": rows[medoid]["id"], "found_by": rows[medoid]["found_by"],
                    "terms": [w for w, _ in sorted(weight.items(), key=lambda kv: (-round(kv[1], 9), kv[0]))[:4]], "members": sorted(rows[i]["id"] for i in members)})
    return out


def open_hours(a: float, z: float) -> float:
    """Support hours (8 to 20 UTC) between two moments."""
    total, day = 0.0, math.floor(a / 86400)
    while day * 86400 < z:
        total += max(0.0, min(z, day * 86400 + 72000) - max(a, day * 86400 + 28800))
        day += 1
    return total / 3600


def cause(times: List[float], events: List[dict], window=WINDOW) -> dict:
    """The change after which a failure started, and the one after which it stopped, when chance is an
    unlikely explanation (p < 0.001) and the rate moved at least threefold."""
    n, found = len(times), {"started": None, "stopped": None}

    def test(e, start, up):
        rows = [t for t in times if t >= start]
        before, after = open_hours(start, e["at"]), open_hours(e["at"], window[1])
        k, m = sum(t >= e["at"] for t in rows), len(rows)
        if not m or not before or not after:
            return None
        share = after / (before + after)
        p = binom_at_least(k, m, share) if up else binom_at_least(m - k, m, 1 - share)
        hot, cold = (k / after, (m - k) / before) if up else ((m - k) / before, k / after)
        return {"p": p, "before": m - k, "after": k, "event": e} if p < 0.001 and hot >= 3 * cold else None

    if n >= 5:
        hits = [h for h in (test(e, window[0], True) for e in events) if h]
        found["started"] = min(hits, key=lambda h: (h["p"], h["event"]["at"])) if hits else None
        since = found["started"]["event"]["at"] if found["started"] else window[0]
        hits = [h for h in (test(e, since, False) for e in events if e["at"] > since) if h]
        found["stopped"] = min(hits, key=lambda h: (h["p"], h["event"]["at"])) if hits else None
    return found


def check_draft(b: dict, draft: dict, members: List[dict], cases: List[dict]) -> List[dict]:
    """A new eval case has to catch the failure it came from and let the right answer through."""
    case = {**draft, "id": "draft"}
    ref = json.dumps({"answer": draft["reference"], "citations": draft["context_docs"] if re.search(r"\d", draft["reference"]) or not draft["expect_escalate"] else [],
                      "escalate": draft["expect_escalate"]}, ensure_ascii=False)
    good = score_output(ref, case, b["kb"])
    pii = [x for v in find_pii(draft["reference"]).values() for x in v]
    caught = [m["id"] for m in members if not score_output(m["output"], case, b["kb"])["ok"]]
    mine, close, closest = set(words(draft["question"])), 0.0, None
    for c in cases:
        other = set(words(c["question"]))
        same = c["question"].strip().lower() == draft["question"].strip().lower()  # also when no word is left to compare
        overlap = 1.0 if same else len(mine & other) / (len(mine | other) or 1)
        if overlap > close:
            close, closest = overlap, c["id"]
    return [{"id": "reference", "ok": good["ok"] and not pii, "why": good["why"] or (["contains personal data"] if pii else [])},
            {"id": "catches", "ok": bool(members) and len(caught) * 5 >= len(members) * 4, "why": [f"{len(caught)} of {len(members)}"]},
            {"id": "new", "ok": close < 0.8, "why": [closest] if close >= 0.8 else []}]


# ---------------------------------------------------------------- command line
def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Release gate and routing over the recorded workbench runs.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("gate")
    g.add_argument("candidate")
    g.add_argument("--baseline", default="v11-large")
    r = sub.add_parser("route")
    r.add_argument("--floor", type=float, default=0.95)
    r.add_argument("--max-p95", type=float, default=2200)
    w = sub.add_parser("worth")
    w.add_argument("candidate")
    w.add_argument("--baseline", default="v11-large")
    w.add_argument("--wrong-cost", type=float, default=4.0)
    w.add_argument("--volume", type=int, default=40000)
    for x in (g, r, w):
        x.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    b = load_bench()
    if args.cmd == "route":
        res = routing(b, b["traffic"], args.floor, args.max_p95)
        best = res["best"]
        print(json.dumps(res, indent=2) if args.json else "no split keeps those limits" if best is None else
              "\n".join([f"{s:<14}{v}" for s, v in best["map"].items()] + ["", f"pass {best['pass']:.1%} (held out {res['held_out']:.1%})  "
                        f"${best['cost'] * 1000:.2f} per 1,000  p95 {best['p95']:.0f} ms"]))
        return 0 if best else 1
    known = [v["id"] for v in b["variants"]]
    if args.candidate not in known or args.baseline not in known:
        print(f"unknown variant; use one of {', '.join(known)}", file=sys.stderr)
        return 2
    if args.cmd == "worth":
        from .stakes import impact, monthly
        imp = impact(b, args.baseline, args.candidate, b["traffic"])
        month = monthly(imp, args.volume, args.wrong_cost)
        at = imp["break_even"]
        print(json.dumps({**imp, "monthly": month}, indent=2) if args.json else "\n".join(
            [f"{args.candidate} instead of {args.baseline}, {args.volume:,} answers a month, ${args.wrong_cost:g} a wrong answer",
             f"  model cost      {-month['model']:+,.0f} $", f"  wrong answers   {month['wrong']:+,.0f}", f"  all in          {-month['net']:+,.0f} $"]
            + ([f"  breaks even at  ${at['at']:.3f} a wrong answer"] if at["at"] else [])))
        return 0 if month["net"] >= 0 else 1
    res = gate(b, args.baseline, args.candidate)
    if args.json:
        print(json.dumps(res, indent=2))
    else:
        print(f"{args.candidate} against {args.baseline}: {res['verdict']}")
        for c in res["checks"]:
            value = f"{c['value']}" if c["id"] in ("guardrails", "critical") else f"{c['value']:+.1%}"
            print(f"  {c['status']:<9}{c['id']:<12}{value:>8}  {', '.join(c['cases'][:4])}")
    return {"ready": 0, "blocked": 1, "unclear": 3}[res["verdict"]]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
