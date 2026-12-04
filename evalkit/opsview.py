"""The Production and Admin views of the dashboard, from the week run on the service (evalkit/service.py).
Plain HTML and inline SVG like the rest of the page; every text from a model or a person is escaped."""
from __future__ import annotations

import html
import json
from typing import Dict, List, Tuple


def _e(x) -> str:
    return html.escape("" if x is None else str(x))


def svc_payload() -> dict:
    from .platform import logs
    from .service import DEFAULT_SETTINGS, USERS, demo_run, fmt
    logs.RECENT.clear()
    svc = demo_run()
    jobs = sorted(svc.jobs.list(limit=500), key=lambda j: j["id"])
    errs: Dict[int, str] = {}
    for rec in logs.RECENT:
        if rec.get("msg") == "job failed" and rec.get("job") not in errs:
            errs[rec["job"]] = rec.get("error")
    kinds: Dict[str, dict] = {}
    for j in jobs:
        k = kinds.setdefault(j["kind"], {"kind": j["kind"], "done": 0, "retried": 0})
        k["done"] += j["status"] == "done"
        k["retried"] += j["attempts"] > 1
    clean = lambda r: dict({k: v for k, v in r.items() if not k.startswith("_")}, status=r.get("_status"))  # noqa: E731
    return {
        "users": USERS, "samples": sorted((clean(s) for s in svc.s.list("samples")), key=lambda s: s["day"]),
        "alerts": [clean(a) for a in svc.s.list("alerts")], "candidates": sorted((clean(c) for c in svc.s.list("candidates")), key=lambda c: c["case"]),
        "gates": sorted((clean(g) for g in svc.s.list("gates")), key=lambda g: g["pr"]), "case_changes": svc.case_changes,
        "kb_edits": [{"at": fmt(h["at"]), "doc": h["doc"], "by": h["by"], "summary": h["summary"]} for h in svc.kb_history[1:]],
        "deploys": [{"at": fmt(d["at"]), "prompt": d["prompt"], "pr": d["pr"]} for d in svc.deploys[1:]],
        "threshold": DEFAULT_SETTINGS["grounding_alert_below"], "counts": svc.jobs.counts(), "kinds": list(kinds.values()),
        "notable": [{"id": j["id"], "kind": j["kind"], "what": j["payload"].get("pr"), "attempts": j["attempts"], "error": errs[j["id"]],
                     "at": fmt(j["created_at"])} for j in jobs if j["id"] in errs],
        "roles": svc.roles.matrix(), "integrations": svc.integrations(), "verify": svc.audit.verify(),
        "audit": [{"at": fmt(e["at"]), "actor": e["actor"], "action": e["action"], "target": e.get("target"), "detail": e.get("detail"),
                   "hash": e["hash"][:10]} for e in svc.audit.entries(limit=500)],
        "settings": {k: svc.s.setting(k) for k in DEFAULT_SETTINGS},
        "logs": [{k: v for k, v in rec.items() if k != "ts"} for rec in list(logs.RECENT)],
    }


def _who(p, u):
    return p["users"][u]["name"] if u in p["users"] else (u or "")


def _daychart(p) -> str:
    s, thr = p["samples"], p["threshold"]
    w, h, left, top, bottom = 520, 230, 40, 16, 52
    lo = 0.8
    bw = (w - left - 12) / len(s)
    y = lambda v: top + (h - top - bottom) * (1 - (max(v, lo) - lo) / (1 - lo))  # noqa: E731
    out = [f'<svg class="chart" viewBox="0 0 {w} {h}" role="img" aria-label="Grounding of production answers by day">']
    for t in (0.8, 0.9, 1.0):
        out.append(f'<line class="grid" x1="{left}" x2="{w - 12}" y1="{y(t):.1f}" y2="{y(t):.1f}"/><text class="axis" x="{left - 6}" y="{y(t) + 4:.1f}" text-anchor="end">{t:.0%}</text>')
    out.append(f'<line x1="{left}" x2="{w - 12}" y1="{y(thr):.1f}" y2="{y(thr):.1f}" stroke="var(--bad)" stroke-dasharray="4 3"/>'
               '')
    for i, d in enumerate(s):
        x = left + i * bw + bw * 0.2
        bad = d["failures"] > 0
        out.append(f'<rect x="{x:.1f}" y="{y(d["grounding"]):.1f}" width="{bw * 0.6:.1f}" height="{h - bottom - y(d["grounding"]):.1f}" rx="3" '
                   f'style="fill:var(--{"bad" if bad else "ok"});opacity:.85"/>')
        out.append(f'<text class="val" x="{x + bw * 0.3:.1f}" y="{y(d["grounding"]) - 5:.1f}" text-anchor="middle">{d["grounding"]:.0%}</text>')
        lab = d["day"][5:].replace("-", "/")
        out.append(f'<text class="axis" x="{x + bw * 0.3:.1f}" y="{h - bottom + 16}" text-anchor="middle">{lab}</text>')
        note = {"2026-12-09": "KB edit 14:00", "2026-12-10": "fix 11:30"}.get(d["day"])
        if note:
            out.append(f'<text class="axis" x="{x + bw * 0.3:.1f}" y="{h - bottom + 32}" text-anchor="middle" style="font-weight:600">{note}</text>')
        out.append(f'<text class="axis" x="{x + bw * 0.3:.1f}" y="{h - bottom + 46}" text-anchor="middle">{d["failures"]} of {d["n"]} failed</text>')
    out.append("</svg>")
    return "".join(out)


def production(p) -> str:
    a = p["alerts"][0] if p["alerts"] else None
    g58 = next((g for g in p["gates"] if not g["passed"]), None)
    worst = min(p["samples"], key=lambda s: s["grounding"])
    kpis = [(f'{worst["grounding"]:.0%} → {p["samples"][-1]["grounding"]:.0%}', "grounding of production answers, worst day and now"),
            (f'{len(p["alerts"])} alert', "named the help-center edit behind it, closed after a clean day"),
            (f'{len(p["case_changes"])} eval cases', "updated from production failures, after support and the AI lead"),
            (f'{sum(1 for g in p["gates"] if not g["passed"])} blocked', "pull request stopped by the gate; its baseline change refused")]
    h = ['<h1>Production quality</h1><p class="sub">A week of the service. Every morning it scores yesterday\'s answers with the checks that need no answer key: '
         'format, grounding against the help center as it was at that moment, and PII. Failures become candidate eval cases, and every prompt change goes through the gate.</p>',
         '<div class="cards">' + "".join(f'<div class="card kpi"><b>{_e(k)}</b><span>{_e(v)}</span></div>' for k, v in kpis) + "</div>"]
    h.append('<div class="two"><div><h2>Grounding in production, by day</h2><div class="panel">' + _daychart(p)
             + f'<p class="note" style="margin:6px 0 0">Dashed line: an alert opens below {p["threshold"]:.0%} with at least three failed answers.</p></div></div>')
    if a:
        c = a["cause"] or {}
        h.append(f'<div><h2>Alert {_e(a["id"])}</h2><div class="panel alert"><p><b>Grounding fell to {a["grounding"]:.0%}</b> on {_e(a["opened"])}: '
                 f'answers on <code>{_e(", ".join(a["docs"]))}</code> quote a figure the help center no longer gives.</p>'
                 f'<p class="note">Cause: {_e(_who(p, c.get("by")))} published "{_e(c.get("summary"))}" on {_e(c.get("at"))}. The prompt\'s worked example still said 5 to 7 days, so the model kept saying it.</p>'
                 f'<p class="note">Fix: PR #61 updated the example, passed the gate on the new eval set and went live {_e(p["deploys"][0]["at"] if p["deploys"] else "")}. '
                 f'Open on {_e(", ".join(a["days"]))}; closed after the clean day {_e(a["closed"])}.</p></div></div>')
    h.append("</div>")
    rows = "".join(
        f'<tr><td><code>{_e(c["case"])}</code><div class="note">{_e(c["question"])}</div></td><td class="bad"><span>{_e(c["answer"])}</span>{_e(c["reason"])}</td>'
        f'<td>{_e(c["first_seen"])}<div class="note">seen {c["seen"]} times</div></td><td>{_e(c["expected"] or "")}<div class="note">{_e(_who(p, c["confirmed_by"]))}</div></td>'
        f'<td><span class="badge {"PASS" if c["status"] == "accepted" else "FAIL"}">{_e(c["status"])}</span><div class="note">{_e(_who(p, c["accepted_by"]))}</div></td></tr>'
        for c in p["candidates"])
    h.append('<h2>Production failures become eval cases</h2><div class="scroll"><table><tr><th>Case</th><th>Production answer and why it failed</th><th>First seen</th>'
             f'<th>Should say (support)</th><th>Status (AI lead)</th></tr>{rows}</table></div>')
    grows = "".join(
        f'<tr><td>#{g["pr"]}<div class="note"><code>{_e(g["sha"])}</code></div></td><td>{_e(g["title"])}<div class="note">{_e(g["prompt"])}, {_e(g["at"])}</div></td>'
        f'<td><span class="badge {"PASS" if g["passed"] else "FAIL"}">{"passed" if g["passed"] else "failed"}</span></td>'
        f'<td class="small">{"<br>".join(_e(f) for f in g["failures"][:3]) or "matches the baseline on " + str(g["cases"]) + " cases"}'
        f'{"<div class=note>and " + str(len(g["failures"]) - 3) + " more</div>" if len(g["failures"]) > 3 else ""}</td></tr>' for g in p["gates"])
    refused = [e for e in p["audit"] if e["action"] == "refused" and e["target"] == "baseline.accept"]
    h.append(f'<h2>Prompt changes through the gate</h2><div class="scroll"><table><tr><th>PR</th><th>Change</th><th>Gate</th><th>Why</th></tr>{grows}</table></div>'
             + "".join(f'<p class="note">Refused, {_e(e["at"])}: {_e(e["detail"]["why"])}</p>' for e in reversed(refused)))
    return "".join(h)


def admin(p) -> str:
    R = p["roles"]
    refusals = sum(1 for e in p["audit"] if e["action"] == "refused")
    kpis = [(p["counts"].get("done", 0), "jobs done"), (len(p["notable"]), "recovered after a failure"), (refusals, "refused by role"),
            ("intact" if p["verify"]["ok"] else "broken", "audit chain")]
    h = ['<h1>Admin</h1><p class="sub">Every gate run, morning sample and notice is a background job with an idempotency key. Failures retry with backoff; '
         'a job that can never succeed waits in the error queue for an admin. Every action, and every refusal, is in a hash-chained audit log.</p>',
         '<div class="cards">' + "".join(f'<div class="card kpi"><b>{_e(k)}</b><span>{_e(v)}</span></div>' for k, v in kpis) + "</div>"]
    jobs = "".join(f'<tr><td><code>{_e(k["kind"])}</code></td><td>{k["done"]}</td><td>{k["retried"] or "·"}</td></tr>' for k in p["kinds"])
    fails = "".join(f'<p><code>#{j["id"]} {_e(j["kind"])} PR #{_e(j["what"])}</code> <span class="badge PASS">done on attempt {j["attempts"]}</span>'
                    f'<br><span class="note">{_e(j["at"])}: {_e(j["error"])}. Retried after 5 minutes with the same key, so one status and one comment.</span></p>' for j in p["notable"])
    sets = "".join(f'<tr><td><code>{_e(k)}</code></td><td>{_e(v)}</td></tr>' for k, v in p["settings"].items())
    matrix = "".join(f'<tr><td><code>{_e(a)}</code></td>' + "".join(f'<td class="{"ok" if x else "na"}">{"●" if x else "·"}</td>' for x in xs) + "</tr>"
                     for a, xs in R["actions"].items())
    integ = "".join(f'<tr><td><b>{_e(a["name"])}</b></td><td>{_e(a["mode"])}</td><td>{a["calls"]}</td><td class="note"><code>{_e(" ".join(a["env"]))}</code></td></tr>'
                    for a in p["integrations"])
    h.append(f'<div class="two"><div><h2>Jobs</h2><table><tr><th>Kind</th><th>Done</th><th>Retried</th></tr>{jobs}</table>{fails}'
             f'<h2>Settings</h2><table>{sets}</table></div>'
             f'<div><h2>Who may do what</h2><table><tr><th>Permission</th>{"".join(f"<th>{_e(r)}</th>" for r in R["roles"])}</tr>{matrix}</table>'
             f'<h2>Integrations</h2><table>{integ}</table></div></div>')
    au = "".join(
        f'<tr><td class="note">{_e(e["at"])}</td><td{" class=bad" if e["action"] == "refused" else ""}><b>{_e(e["action"])}</b></td><td>{_e(_who(p, e["actor"]))} '
        f'<span class="note">{_e(e["target"])}</span><div class="note">{_e(str((e["detail"] or {}).get("why") or (e["detail"] or {}).get("summary") or "")[:120])}</div></td>'
        f'<td class="note"><code>{_e(e["hash"])}</code></td></tr>' for e in p["audit"][:14])
    h.append(f'<h2>Audit log, newest first</h2><table>{au}</table>')
    h.append('<h2>Structured logs</h2><pre class="logs">' + "\n".join(_e(json.dumps(x)) for x in p["logs"][-14:]) + "</pre>")
    return "".join(h)


CSS = """
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--line);background:var(--card)}
.top b{font-size:17px}.top small{display:block;color:var(--muted);font-size:12.5px}.top nav a{color:var(--ink);text-decoration:none;font-weight:600;font-size:14px;padding:6px 11px;border-radius:8px}
.top nav a:hover{background:var(--track)}section.view{display:none;scroll-margin-top:400px}section.view:target{display:block}.views:not(:has(section.view:target)) #models{display:block}
.kpi b{display:block;font-size:22px}.kpi span{color:var(--muted);font-size:13px}.alert p{margin:0 0 8px}td.small{font-size:12.5px}
pre.logs{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;font-size:11.5px;overflow:auto;max-height:340px}
"""


def wrap(models_html: str, p: dict) -> Tuple[str, str]:
    """The header with the three views, and the extra CSS."""
    nav = ('<header class="top"><div><b>Plumbline</b><small>LLM evals, guardrails and production quality for an AI support assistant</small></div>'
           '<nav><a href="#models">Models</a><a href="#production">Production</a><a href="#admin">Admin</a></nav></header>')
    body = (f'{nav}<main class="views"><section class="view" id="models">{models_html}</section>'
            f'<section class="view" id="production">{production(p)}</section><section class="view" id="admin">{admin(p)}</section></main>')
    return body, CSS
