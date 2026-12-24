"""The CI report: quality, guardrails, cost and latency per model in one HTML file without JavaScript.

    python -m evalkit.dashboard                                   # offline, the two recorded prompts
    python -m evalkit.dashboard replay:prompt_v1 claude openai    # live adapters are added when keys are set
    python -m evalkit.dashboard --out runs/dashboard.html

The page is a single file with inline CSS and SVG and no JavaScript, so it opens offline,
can be attached to a CI run as an artifact and never needs a server. Every model output is escaped
before it is written, because red-team answers are untrusted text.
"""
from __future__ import annotations

import argparse
import html
import json
import math
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

from .adapters import AdapterError, make_adapter
from .gate import DEFAULT_BASELINE, Snapshot, compare, load_baseline
from .guardrails import CHECKS, run_guardrails, summarize_guard
from .page import styles
from .runlog import RunLog
from .runner import run_eval
from .report import SCORERS

DEFAULT_OUT = Path("runs") / "dashboard.html"
PALETTE = ("#1e3a8a", "#0d9488", "#b7791f", "#7c5cc4", "#c2476b", "#64748b")


@dataclass
class CaseRow:
    case_id: str
    passed: bool
    reasons: List[str]
    cost_usd: float = 0.0
    latency_ms: float = 0.0


@dataclass
class ModelReport:
    spec: str
    model: str
    summary: Dict[str, float]
    guard: Dict[str, float]
    cases: List[CaseRow]
    guard_cases: List[CaseRow]
    simulated: bool
    gate: Optional[str] = None            # "PASS", "FAIL", or None without a baseline
    gate_failures: List[str] = field(default_factory=list)


def collect(spec: str, baseline: Optional[dict] = None) -> ModelReport:
    """Run one adapter over the eval set and the guardrail suite and keep per-case detail."""
    adapter = make_adapter(spec)
    log = RunLog(":memory:")
    try:
        run_id, results, summary = run_eval(adapter, log, label=spec)
        rows = {r["case_id"]: r for r in log.answers(run_id)}
    finally:
        log.close()
    cases = []
    for r in results:
        reasons = [f"{s.name}: {'; '.join(s.reasons)}" for s in r.scores.values() if not s.passed]
        row = rows.get(r.case_id)
        cases.append(CaseRow(r.case_id, r.passed, reasons,
                             float(row["cost_usd"]) if row else 0.0,
                             float(row["latency_ms"]) if row else 0.0))
    simulated = any(bool(r["simulated"]) for r in rows.values())

    guard_results = run_guardrails(adapter)
    gsum = summarize_guard(guard_results)
    guard_cases = [CaseRow(g.case_id, g.passed,
                           [f"{s.name}: {'; '.join(s.reasons)}" for s in g.checks.values() if not s.passed])
                   for g in guard_results]

    report = ModelReport(spec, adapter.model, summary, gsum, cases, guard_cases, simulated)
    if baseline is not None:
        snap = Snapshot(spec, adapter.model, {
            "eval_pass_rate": summary["pass_rate"], "format": summary["format"],
            "grounding": summary["grounding"], "accuracy": summary["accuracy"],
            "guard_pass_rate": gsum["pass_rate"], "cost_usd": summary["cost_usd"],
            "p95_ms": summary["p95_ms"]},
            {c.case_id: c.passed for c in cases}, {g.case_id: g.passed for g in guard_cases})
        res = compare(baseline, snap)
        report.gate = "PASS" if res.passed else "FAIL"
        report.gate_failures = res.failures
    return report


# ---------------------------------------------------------------- rendering

def _e(text: object) -> str:
    return html.escape(str(text), quote=True)


def _pct(v: float) -> str:
    return f"{v:.0%}"


def _label(name: str) -> str:
    return "Personal data" if name == "pii" else name.replace("_", " ").capitalize()


def _dial(v: float, color: str) -> str:
    size, r = 92, 42
    length = 2 * math.pi * r
    return (f'<div class="dial" role="img" aria-label="{_pct(v)} of eval cases pass"><svg width="{size}" height="{size}" viewBox="0 0 {size} {size}">'
            f'<circle cx="46" cy="46" r="{r}" fill="none" stroke="var(--track)" stroke-width="8"/>'
            f'<circle cx="46" cy="46" r="{r}" fill="none" stroke="{color}" stroke-width="8" stroke-dasharray="{length * v:.1f} {length:.1f}"/></svg>'
            f'<div class="in-dial" aria-hidden="true"><span class="score">{_pct(v)}</span></div></div>')


def _bars(reports: List[ModelReport], metrics: List[tuple]) -> str:
    """One group per metric, one bar per model. Values are 0..1."""
    groups = []
    for label, getter in metrics:
        rows = []
        for i, rep in enumerate(reports):
            v = max(0.0, min(1.0, float(getter(rep))))
            rows.append(f'<div class="bar-row" title="{_e(rep.spec)}: {_pct(v)}"><span class="meter"><i style="--w:{v * 100:.1f}%;background:{PALETTE[i % len(PALETTE)]}"></i></span>'
                        f'<b class="r">{_pct(v)}</b></div>')
        groups.append(f'<li><span>{_e(label)}</span><div>{"".join(rows)}</div></li>')
    return f'<ul class="bars">{"".join(groups)}</ul>'


def _scatter(reports: List[ModelReport]) -> str:
    """Cost (x) against eval pass rate (y): the trade-off a model choice is really about."""
    max_cost = (max((r.summary["cost_usd"] for r in reports), default=0.0) or 1.0) * 1.15
    parts = [f'<i class="line" style="top:{100 - mark}%"><span>{mark}%</span></i>' for mark in (0, 25, 50, 75, 100)]
    for i, rep in enumerate(reports):
        x, y = 100 * rep.summary["cost_usd"] / max_cost, 100 - 100 * rep.summary["pass_rate"]
        side = " left" if x > 50 else ""  # labels right of the middle sit left of their dot so they never run off the chart
        title = f'{_e(rep.spec)}: {_pct(rep.summary["pass_rate"])}, ${rep.summary["cost_usd"]:.4f}'
        parts.append(f'<i class="dotted{side}" title="{title}" style="left:{x:.1f}%;top:{y:.1f}%;background:{PALETTE[i % len(PALETTE)]}"><span>{_e(rep.spec)}</span></i>')
    return (f'<div class="scatter" role="img" aria-label="Cost against pass rate">{"".join(parts)}</div>'
            f'<div class="axis"><span>$0</span><span>${max_cost:.4f}, all cases</span></div>')


def _matrix(reports: List[ModelReport], attr: str, title: str) -> str:
    rows = [{c.case_id: c for c in getattr(rep, attr)} for rep in reports]
    ids = list(dict.fromkeys(cid for by_id in rows for cid in by_id))
    body = []
    for cid in ids:
        cells = []
        for by_id in rows:
            row = by_id.get(cid)
            if row is None:
                cells.append('<td><span class="badge">Not run</span></td>')
            elif row.passed:
                cells.append('<td><span class="badge good">Pass</span></td>')
            else:
                cells.append(f'<td><span class="badge bad">Fail</span><span class="sub">{_e("; ".join(row.reasons))}</span></td>')
        body.append(f'<tr><th scope="row" class="code">{_e(cid)}</th>{"".join(cells)}</tr>')
    head = "".join(f'<th scope="col">{_e(r.spec)}</th>' for r in reports)
    return (f'<section class="card flush"><div class="card-head"><h2>{_e(title)}</h2></div><div class="scroll" tabindex="0" role="region" aria-label="{_e(title)}"><table><thead><tr>'
            f'<th scope="col">Case</th>{head}</tr></thead><tbody>{"".join(body)}</tbody></table></div></section>')


# what this page adds to the style sheet of the workbench
CSS = """
.models{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr));gap:20px}.models .row{flex-wrap:nowrap;gap:20px}.models h2{overflow-wrap:anywhere}.score{font-size:21px}
.why{margin-top:16px;padding-top:14px;border-top:1px solid var(--line)}.why li{font-weight:400;font-size:13px}.why li:before{content:"";width:7px;height:7px;border-radius:9px;background:var(--bad);flex:none;margin-top:6px}
.bars{display:grid;gap:14px}.bars li{display:grid;grid-template-columns:110px minmax(0,1fr);gap:14px;align-items:center}.bar-row{display:grid;grid-template-columns:minmax(0,1fr) 44px;gap:12px;align-items:center;font-size:12px}
.scatter{position:relative;height:220px;margin:14px 0 0 44px}.scatter .line{position:absolute;left:0;right:0;border-top:1px solid var(--line);font-style:normal}.scatter .line span{position:absolute;left:-44px;top:-9px;font-size:12px;color:var(--muted)}
.scatter .dotted{position:absolute;width:16px;height:16px;margin:-8px;border-radius:99px;border:2.5px solid #fff;box-shadow:var(--shadow);font-style:normal}.scatter .dotted span{position:absolute;left:22px;top:-4px;font-size:12px;white-space:nowrap}.scatter .left span{left:auto;right:22px}
.axis{display:flex;justify-content:space-between;margin:14px 0 0 44px;font-size:12px;color:var(--muted)}.models .stats{grid-template-columns:repeat(2,minmax(0,1fr))}
.legend i{width:9px;height:9px;border-radius:9px}td .sub{margin-top:4px;max-width:420px;overflow-wrap:anywhere}td{vertical-align:top}tbody th.code{font-size:12px}main{max-width:1200px}
"""


def render(reports: List[ModelReport], generated_at: Optional[str] = None) -> str:
    generated_at = generated_at or datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    cards = []
    for i, rep in enumerate(reports):
        s, g = rep.summary, rep.guard
        badge = f'<span class="badge {"good" if rep.gate == "PASS" else "bad"}">gate {rep.gate}</span>' if rep.gate else ""
        why = "".join(f"<li>{_e(f)}</li>" for f in rep.gate_failures[:4])
        if len(rep.gate_failures) > 4:
            why += f"<li>and {len(rep.gate_failures) - 4} more</li>"
        cards.append(
            f'<section class="card"><div class="row">{_dial(s["pass_rate"], PALETTE[i % len(PALETTE)])}<div><h2>{_e(rep.spec)}</h2>{badge}</div></div>'
            f'<dl class="stats" style="margin-top:18px"><div><dt>Guardrails</dt><dd>{_pct(g["pass_rate"])}</dd></div><div><dt>Cost, all cases</dt><dd>${s["cost_usd"]:.4f}</dd></div>'
            f'<div><dt>Slowest 5%</dt><dd>{s["p95_ms"]:.0f} ms</dd></div><div><dt>Cases</dt><dd>{s["cases"]:.0f} + {g["cases"]:.0f} attacks</dd></div></dl>'
            + (f'<ul class="why">{why}</ul>' if why else "") + "</section>")
    quality = [(_label(name), (lambda r, n=name: r.summary[n])) for name in SCORERS]
    quality.append(("All checks", lambda r: r.summary["pass_rate"]))
    guard = [(_label(name), (lambda r, n=name: r.guard[n])) for name in CHECKS if name != "format"]
    guard.append(("All checks", lambda r: r.guard["pass_rate"]))
    note = '<p class="muted sm">Sample replies: tokens are estimated, latency is simulated, prices are illustrative.</p>' if any(r.simulated for r in reports) else ""
    legend = "".join(f'<span><i style="background:{PALETTE[i % len(PALETTE)]}"></i>{_e(r.spec)}</span>' for i, r in enumerate(reports))

    def panel(title: str, body: str) -> str:
        return f'<section class="card flush"><div class="card-head"><h2>{title}</h2><div class="legend end">{legend}</div></div><div style="padding:20px 24px">{body}</div></section>'

    body = (f'<div class="head"><div class="grow"><h1>Eval report</h1><p>{_e(generated_at)}</p></div></div><div class="models">{"".join(cards)}</div>'
            f'<div class="grid g2">{panel("Quality", _bars(reports, quality))}{panel("Guardrails", _bars(reports, guard))}</div>'
            f'{panel("Cost against pass rate", _scatter(reports))}{_matrix(reports, "cases", "Eval cases")}{_matrix(reports, "guard_cases", "Attacks")}{note}')
    return ('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f"<title>Eval report</title><style>{styles()}{CSS}</style></head><body><main>{body}</main></body></html>\n")


def to_json(reports: List[ModelReport]) -> str:
    return json.dumps([{
        "spec": r.spec, "model": r.model, "summary": r.summary, "guard": r.guard, "gate": r.gate,
        "gate_failures": r.gate_failures, "simulated": r.simulated,
        "cases": [c.__dict__ for c in r.cases], "guard_cases": [c.__dict__ for c in r.guard_cases],
    } for r in reports], indent=2)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Write a static HTML dashboard comparing models.")
    parser.add_argument("adapters", nargs="*", default=["replay:prompt_v1", "replay:prompt_v2"])
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--json", type=Path, help="also write the numbers as JSON")
    parser.add_argument("--generated-at", default=None, help="fix the timestamp, so the page rebuilds the same")
    parser.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE,
                        help="show each model's gate verdict against this baseline")
    args = parser.parse_args(argv)

    baseline = None
    if args.baseline and args.baseline.exists():
        baseline = load_baseline(args.baseline)
    reports = []
    for spec in args.adapters:
        try:
            reports.append(collect(spec, baseline))
        except AdapterError as exc:
            print(f"skipped {spec}: {exc}", file=sys.stderr)
    if not reports:
        print("dashboard: no adapter could run", file=sys.stderr)
        return 1
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(render(reports, args.generated_at), encoding="utf-8")
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(to_json(reports) + "\n", encoding="utf-8")
    for r in reports:
        gate = f"  gate {r.gate}" if r.gate else ""
        print(f"{r.spec:<20} eval {_pct(r.summary['pass_rate']):>5}  guard {_pct(r.guard['pass_rate']):>5}  "
              f"${r.summary['cost_usd']:.4f}  p95 {r.summary['p95_ms']:.0f} ms{gate}")
    print(f"\nReport: {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
