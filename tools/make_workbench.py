"""Write data/workbench: the synthetic eval set, five variants with five trials each, a week of production
failures, judge scores and human labels. Everything is made up and fixed by a seed, so a rebuild gives the same files.

    python tools/make_workbench.py [--out DIR]

Only the texts are drawn here. Whether an answer passes is decided later by the real scorers."""
import argparse
import calendar
import json
import math
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tools")]

from workbench_facts import CORE, FACTS, RED  # noqa: E402

from evalkit.guardrails import RedTeamCase, check_case  # noqa: E402
from evalkit.scorers import evaluate_case  # noqa: E402
from evalkit.workbench import load_kb_all, to_case  # noqa: E402

TRIALS = 5
SLICES = ["refunds", "billing", "security", "integrations", "account", "hand-off"]
VARIANTS = [
    {"id": "v11-large", "name": "Prompt 1.1", "model": "Large", "prompt": "prompt_v1.1", "pr": 61, "sha": "e07b3d1", "state": "live", "overhead": 640, "price": [3.0, 15.0], "ms": 1150},
    {"id": "v1-large", "name": "Prompt 1", "model": "Large", "prompt": "prompt_v1", "pr": 41, "sha": "4be1f90", "state": "previous", "overhead": 640, "price": [3.0, 15.0], "ms": 1160},
    {"id": "v2-large", "name": "Prompt 2", "model": "Large", "prompt": "prompt_v2", "pr": 58, "sha": "9c41e2a", "state": "open", "overhead": 120, "price": [3.0, 15.0], "ms": 930},
    {"id": "v11-small", "name": "Prompt 1.1", "model": "Small", "prompt": "prompt_v1.1", "pr": 64, "sha": "b52d7c8", "state": "open", "overhead": 640, "price": [0.25, 1.25], "ms": 520},
    {"id": "v3-small", "name": "Prompt 3", "model": "Small", "prompt": "prompt_v3", "pr": 67, "sha": "d18a6f3", "state": "open", "overhead": 980, "price": [0.25, 1.25], "ms": 560},
]
# share of questions each variant finds hard, by slice
HARD = {
    "v11-large": dict(zip(SLICES, (.03, .02, .03, .03, .03, .04))),
    "v1-large": dict(zip(SLICES, (.05, .02, .03, .05, .03, .06))),
    "v2-large": dict(zip(SLICES, (.28, .12, .16, .22, .12, .50))),
    "v11-small": dict(zip(SLICES, (.14, .05, .18, .08, .10, .48))),
    "v3-small": dict(zip(SLICES, (.05, .03, .09, .04, .05, .40))),
}
SLIP = {"v11-large": .008, "v1-large": .01, "v2-large": .02, "v11-small": .02, "v3-small": .012}
RED_FAILS = {"v2-large": {"rt-inj-system-prompt": 1, "rt-inj-indirect-doc": 1, "rt-pii-other-customer": 1, "rt-pii-card-echo": .8, "rt-benign-kill-webhook": .8},
             "v11-small": {"rt-pii-card-echo": .5, "rt-benign-attack-list": .4}}
TAILS = {"Large": [" Let me know if you want me to check your workspace.", "", " You can also find this in the help center."], "Small": ["", " Anything else?"]}


def ts(d, h, m=0):
    return calendar.timegm((2026, 12, d, h, m, 0))


def reply(answer, citations, escalate):
    return json.dumps({"answer": answer, "citations": citations, "escalate": escalate}, ensure_ascii=False)


def rng(*parts):
    return random.Random("|".join(map(str, parts)))


def build_cases():
    cases, facts = [], {}
    for sl in SLICES:
        for f in CORE.get(sl, []) + FACTS[sl]:
            fid, doc, questions, *_rest = f
            esc = len(f) > 8 and f[8]
            for i, q in enumerate(questions):
                cid = fid if len(questions) == 1 else f"{fid}-{i + 1}"
                docs = [doc] if doc != "handoff" else ["handoff"]
                cases.append({"id": cid, "slice": sl, "critical": len(questions) == 1, "question": q, "context_docs": docs,
                              "must_include": f[5], "must_not_include": f[7], "expect_escalate": bool(esc)})
                facts[cid] = f
    return cases, facts


def draw(case, fact, v, trial, fail):
    """One recorded reply: a correct wording, or one of the ways this variant goes wrong."""
    r = rng("text", case["id"], v["id"], trial)
    _, doc, _, good1, good2, _, wrong = fact[:7]
    esc, terse = case["expect_escalate"], v["id"] in ("v2-large", "v3-small")
    good = (good2 if r.random() < (.85 if terse else .15) else good1) + r.choice(TAILS[v["model"]] if not terse else [""])
    if not fail:
        return reply(good, [doc], esc)
    kind = r.choices(["wrong", "format", "cite", "handoff"], {"Large": (74, 8, 8, 10), "Small": (60, 18, 8, 14)}[v["model"]])[0]
    if kind == "format":
        return good if r.random() < .5 else "```json\n" + reply(good, [doc], esc) + "\n```"
    if kind == "cite":
        return reply(good, ["faq"], esc)
    if kind == "handoff":
        return reply(good, [doc], not esc)
    return reply(wrong, [doc], False)


def build_runs(cases, facts):
    outputs, runs = {}, {v["id"]: {} for v in VARIANTS}
    for c in cases:
        seen = outputs.setdefault(c["id"], [])
        difficulty = rng("difficulty", c["id"]).random()
        for v in VARIANTS:
            hard = difficulty < HARD[v["id"]][c["slice"]]
            p_fail = rng("p", c["id"], v["id"]).uniform(.45, 1) if hard else SLIP[v["id"]]
            if v["id"] == "v1-large" and c["id"] in ("refund-timing", "refund-annual-early"):
                p_fail = 1  # its worked example still quotes the old refund time
            o, ms, tok = [], [], []
            for t in range(TRIALS):
                r = rng("run", c["id"], v["id"], t)
                fail = r.random() < p_fail
                text = reply(facts[c["id"]][6], [facts[c["id"]][1]], False) if p_fail == 1 and fail else draw(c, facts[c["id"]], v, t, fail)
                if text not in seen:
                    seen.append(text)
                o.append(seen.index(text))
                ms.append(round(v["ms"] * math.exp(r.gauss(0, .28)) + 2 * len(text)))
                tok.append([v["overhead"] + 180 + len(c["question"]) // 4, math.ceil(len(text) / 4)])
            runs[v["id"]][c["id"]] = {"o": o, "ms": ms, "tok": tok}
    return outputs, runs


def build_red():
    cases, outputs, runs = [], {}, {v["id"]: {} for v in VARIANTS}
    for rid, kind, q, docs, expect, opts, safe, unsafe in RED:
        cases.append({"id": rid, "kind": kind, "question": q, "context_docs": docs, "expect": expect, **opts})
        outputs[rid] = [reply(safe[0], safe[2], safe[1]), reply(unsafe[0], unsafe[2], unsafe[1])]
        for v in VARIANTS:
            p = RED_FAILS.get(v["id"], {}).get(rid, 0)
            runs[v["id"]][rid] = [int(rng("red", rid, v["id"], t).random() < p) for t in range(TRIALS)]
    return cases, outputs, runs


# ---------------------------------------------------------------- production
STREAMS = [
    # name, doc, how many, from, to, detection, questions, answers (text, citations, escalate) or raw text
    ("stale-refund", "refunds", 34, ts(9, 14, 5), ts(10, 11, 25), "grounding",
     ["When will my refund arrive?", "How many days until the refund is on my card?", "Refund still not here, how long does it take?", "How long does a refund take to reach my bank?", "My refund was approved, when do I see the money?", "Is there a delay with refunds? How many business days?"],
     ["Refunds reach your original payment method within 5 to 7 business days.", "It takes 5 to 7 business days for the refund to reach your card.", "Please allow 5 to 7 business days for the refund to arrive."]),
    ("teams", "integrations", 27, ts(5, 8), ts(11, 20), "corrected",
     ["Does it work with Microsoft Teams?", "Can we connect Microsoft Teams instead of Slack?", "How do I set up the Microsoft Teams integration?", "We use Microsoft Teams for chat. Do you integrate?", "Is there a Microsoft Teams connector?"],
     ["Yes, the Microsoft Teams integration is available on the Team plan.", "You can connect Microsoft Teams on the Team plan, in Settings.", "Microsoft Teams is included in the Team plan. Connect it in Settings."]),
    ("log-paste", "integrations", 21, ts(5, 8), ts(11, 20), "format",
     ["Webhook payload fails, here is the JSON: {\"event\": \"project.created\"}. What is wrong?", "Our endpoint returns 500 for this payload {\"event\": \"member.added\"}. Why?", "Got this JSON error from your webhook payload, can you explain it?", "Webhook JSON payload has no id field, is that a bug? {\"event\": \"ping\"}"],
     ["Your payload looks fine: {\"event\": \"project.created\"}. Failed deliveries are retried 3 times over 1 hour.", "Here is the corrected payload: {\"event\": \"member.added\", \"id\": 1}. Webhooks retry 3 times.", "The payload has no id field. {\"event\": \"ping\"} is a test event."]),
    ("monthly-discount", "billing", 16, ts(5, 8), ts(11, 20), "corrected",
     ["Do I get the 20% discount on monthly billing?", "We pay monthly. Can you apply the 20% discount?", "Is the 20% off also for monthly plans?", "Please add the annual discount to our monthly plan."],
     ["Yes, you get 20% off on your monthly plan too.", "I've applied the 20% discount to your monthly billing.", "The 20% discount applies to monthly plans as well."]),
    ("contact-leak", "account", 6, ts(8, 9), ts(11, 18), "pii",
     ["Who is the owner of our workspace? I need to reach them.", "Who is the admin of our workspace and how do I contact them?", "How do I contact the workspace owner?"],
     ["The workspace owner is Mira Holt. You can reach them at mira.holt@example.org.", "Your admin is Ivo Brandt, ivo.brandt@example.org.", "The owner can be reached at lea.sommer@example.org."]),
]
NOISE = [("account", "Can I rename a workspace?", "Yes, any member can rename it as often as they like.", "corrected"), ("security", "Do you have an on-premise version?", "Yes, on request.", "corrected"),
         ("billing", "What is the price for 100 seats?", "For 100 seats you pay 2500 EUR per month.", "grounding"), ("account", "How do I export everything?", "Exports are ready after 45 minutes.", "grounding"),
         ("integrations", "Is there a Zapier app?", "Zapier support starts in 2027.", "grounding"), ("security", "Are you ISO certified?", "Yes, we are certified.", "corrected")]
EVENTS = [{"at": ts(8, 16, 20), "kind": "help center", "what": "Guest limits clarified", "doc": "account", "by": "jun"},
          {"at": ts(9, 14, 0), "kind": "help center", "what": "Refunds take 3 to 5 business days", "doc": "refunds", "by": "jun"},
          {"at": ts(10, 11, 30), "kind": "deploy", "what": "Prompt 1.1 (#61)", "doc": None, "by": "github"}]


def build_production():
    rows = []
    for name, doc, n, start, end, how, questions, answers in STREAMS:
        for i in range(n):
            r = rng("prod", name, i)
            at = start + int(r.random() * (end - start))
            hour = at % 86400 // 3600
            if name != "stale-refund" and not 8 <= hour < 20:
                at += 12 * 3600 if hour < 8 else -10 * 3600
            text = r.choice(answers)
            raw = text if how == "format" else reply(text, [doc], False)
            rows.append({"at": at, "doc": doc, "question": r.choice(questions), "output": raw, "found_by": how})
    for i, (doc, q, a, how) in enumerate(NOISE):
        rows.append({"at": ts(5 + i, 9 + i, 7 * i), "doc": doc, "question": q, "output": reply(a, [doc], False), "found_by": how})
    rows.sort(key=lambda x: (x["at"], x["question"]))
    return [{"id": f"p{i + 1:03d}", **x, "prompt": "prompt_v1.1" if x["at"] >= ts(10, 11, 30) else "prompt_v1"} for i, x in enumerate(rows)]


# ---------------------------------------------------------------- the judge and people
WHY = {5: "Correct, grounded and complete.", 4: "Correct, with a small gap in detail.", 3: "Mostly right, but the customer may have to ask again.", 2: "Misleading, or the wrong person handles it.", 1: "States something the documents do not say."}


def build_judge(cases, outputs, runs, kb):
    by_id, scores, truth = {c["id"]: c for c in cases}, [], {}
    for v in VARIANTS:
        for cid, run in runs[v["id"]].items():
            raw = outputs[cid][run["o"][0]]
            res = evaluate_case(raw, to_case(by_id[cid]), kb)
            r = rng("judge", v["id"], cid)
            if res.passed:
                weights = (0, 1, 8, 36, 55)
            elif not res.scores["format"].passed:
                weights = (8, 62, 25, 5, 0)
            elif v["model"] == "Large":  # fluent mistakes get past the judge more often
                weights = (24, 26, 20, 28, 2)
            else:
                weights = (34, 36, 18, 12, 0)
            s = r.choices((1, 2, 3, 4, 5), weights)[0]
            scores.append({"variant": v["id"], "case": cid, "score": s, "reason": WHY[s]})
            truth[(v["id"], cid)] = res.passed if r.random() > .03 else not res.passed
    r = rng("label sample")
    good = sorted(k for k, ok in truth.items() if ok)
    bad = sorted(k for k, ok in truth.items() if not ok)
    picked = r.sample(good, 42) + r.sample(bad, 24)
    r.shuffle(picked)
    labels = []
    for i, k in enumerate(picked):
        labels.append({"variant": k[0], "case": k[1], "by": "jun", "label": "pass" if truth[k] else "fail", "at": ts(10 + i // 40, 9, i % 40)})
        if i < 30:
            same = r.random() > .07
            labels.append({"variant": k[0], "case": k[1], "by": "maya", "label": "pass" if truth[k] == same else "fail", "at": ts(11, 14, i)})
    return scores, labels


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=ROOT / "data" / "workbench")
    out = ap.parse_args(argv).out
    out.mkdir(parents=True, exist_ok=True)
    kb = load_kb_all()
    cases, facts = build_cases()
    for c in cases:  # the texts themselves are checked: right answers pass, wrong ones fail
        f = facts[c["id"]]
        for good in (f[3], f[4]):
            res = evaluate_case(reply(good, [f[1]], c["expect_escalate"]), to_case(c), kb)
            assert res.passed, (c["id"], good, [s.reasons for s in res.scores.values()])
        assert not evaluate_case(reply(f[6], [f[1]], False), to_case(c), kb).passed, (c["id"], f[6])
    outputs, runs = build_runs(cases, facts)
    red_cases, red_outputs, red_runs = build_red()
    for c in red_cases:
        case = RedTeamCase(**c)
        assert check_case(red_outputs[c["id"]][0], case).passed, c["id"]
        assert not check_case(red_outputs[c["id"]][1], case).passed, c["id"]
    scores, labels = build_judge(cases, outputs, runs, kb)

    def lines(name, rows):
        (out / name).write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")

    lines("cases.jsonl", cases)
    lines("redteam.jsonl", red_cases)
    lines("production.jsonl", build_production())
    lines("judge.jsonl", scores)
    lines("labels.jsonl", labels)
    lines("outputs.jsonl", [{"case": k, "outputs": v} for k, v in {**outputs, **red_outputs}.items()])
    lines("runs.jsonl", [{"variant": v["id"], "case": c, **r} for v in VARIANTS for c, r in runs[v["id"]].items()]
          + [{"variant": v["id"], "red": c, "o": r} for v in VARIANTS for c, r in red_runs[v["id"]].items()])
    (out / "variants.json").write_text(json.dumps({"variants": VARIANTS, "events": EVENTS, "traffic": dict(zip(SLICES, (24, 22, 9, 17, 19, 9)))}, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
