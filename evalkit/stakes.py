"""What a wrong answer costs, and what that makes the cheapest choice.

A cheaper model saves cents per thousand answers and pays for them with extra wrong ones. Both sides are put in
money here: `impact` compares two variants, `cheapest` finds the split of topics with the lowest total cost for
every price of a wrong answer. web/engine.js has the same functions.
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional

from .stats import z_for
from .workbench import per_case, routing

DEFAULT_STAKES = {"volume": 40000, "wrong_cost": 4.0}
STAKES_LIMITS = {"volume": (1, 10 ** 8), "wrong_cost": (0.0, 10000.0)}


def shares(b: dict, mix: Dict[str, float]) -> Dict[str, float]:
    total = sum(mix[s] for s in b["slices"]) or 1
    return {s: mix[s] / total for s in b["slices"]}


def impact(b: dict, baseline: str, candidate: str, mix: Dict[str, float], routes=None, confidence: float = 0.95) -> dict:
    """Per answer: what the candidate saves on the model, how many more answers it gets wrong with the likely range,
    and the price of a wrong answer at which the two cost the same. Topics count by their traffic."""
    old, new, share = per_case(b, baseline, routes), per_case(b, candidate, routes), shares(b, mix)
    saving = extra = centre = var = 0.0
    for s in b["slices"]:
        ids = [c["id"] for c in b["cases"] if c["slice"] == s and c["id"] in old and c["id"] in new]
        n, m = len(ids), len(ids) + 2  # half a question in each cell of the paired table, as in stats.paired
        worse = [old[i]["pass"] / old[i]["n"] - new[i]["pass"] / new[i]["n"] for i in ids]
        mid = sum(worse) / m
        saving += share[s] * sum(old[i]["cost"] - new[i]["cost"] for i in ids) / (n or 1)
        extra += share[s] * sum(worse) / (n or 1)
        centre += share[s] * mid
        var += share[s] ** 2 * ((sum(d * d for d in worse) + 1) / m - mid * mid) / m
    half = z_for(confidence) * math.sqrt(var)
    lo, hi = max(-1.0, centre - half), min(1.0, centre + half)
    kind = "trade" if saving * extra > 0 else "same" if saving == extra == 0 else "gain" if saving >= 0 and extra <= 0 else "loss"
    at = {"at": None, "lo": None, "hi": None}
    if kind == "trade":
        near, far = sorted((abs(lo), abs(hi))) if lo * hi > 0 else (0.0, hi if extra > 0 else -lo)
        at = {"at": saving / extra, "lo": abs(saving) / far if far else None, "hi": abs(saving) / near if near else None}
    return {"kind": kind, "saving": saving, "extra": extra, "extra_lo": lo, "extra_hi": hi, "break_even": at}


def monthly(imp: dict, volume: float, wrong_cost: float) -> dict:
    """The same in a month. `net` is what the candidate saves all in; negative when it costs more."""
    net = lambda extra: volume * (imp["saving"] - extra * wrong_cost)  # noqa: E731
    return {"model": volume * imp["saving"], "wrong": volume * imp["extra"], "net": net(imp["extra"]), "net_lo": net(imp["extra_hi"]), "net_hi": net(imp["extra_lo"])}


def cheapest(b: dict, mix: Dict[str, float], max_p95: float, allowed: Optional[List[str]] = None) -> List[dict]:
    """The splits that are cheapest all in, each with the price of a wrong answer it starts at. A dearer split takes
    over where the wrong answers it avoids pay for it."""
    front = routing(b, mix, 0.0, max_p95, allowed, frontier_p95=max_p95)["frontier"]
    out, i, start = [], 0, 0.0
    while front:
        out.append({**front[i], "from": start})
        rest = [((front[j]["cost"] - front[i]["cost"]) / (front[j]["pass"] - front[i]["pass"]), -front[j]["pass"], j) for j in range(i + 1, len(front))]
        if not rest:
            break
        start, _, i = min(rest, key=lambda r: (round(r[0], 12), r[1]))
    return out


def pick(steps: List[dict], wrong_cost: float) -> Optional[dict]:
    return next((s for s in reversed(steps) if s["from"] <= wrong_cost), None)
