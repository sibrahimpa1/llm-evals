"""The statistics behind a release decision, in plain Python. web/engine.js has the same functions;
tests/test_parity.py keeps the two equal.

Answers are drawn several times per question, so the unit is the question: its score is the share of
trials that passed, and variants are compared question by question. The interval on the difference is the
adjusted paired interval of Agresti and Min: half a question is added to each cell of the paired table
before the normal interval is taken. It has a closed form, so the page can recompute it while a limit is
dragged, and unlike a bootstrap it doesn't shrink to nothing when no question changed.
"""
from __future__ import annotations

import math
from statistics import NormalDist
from typing import Dict, List, Sequence

_N = NormalDist()
POWER_Z = _N.inv_cdf(0.8)


def z_for(confidence: float) -> float:
    return _N.inv_cdf(1 - (1 - confidence) / 2)


def paired(diffs: Sequence[float], confidence: float = 0.95) -> Dict[str, float]:
    """Mean difference with its interval, the one-sided p-value for harm, and the smallest drop
    this many questions would reveal four times out of five."""
    n = len(diffs)
    if n == 0:
        return {"n": 0, "mean": 0.0, "lo": -1.0, "hi": 1.0, "p_harm": 1.0, "mde": 1.0, "sd": 1.0}
    total, squares = sum(diffs), sum(d * d for d in diffs)
    m = n + 2
    centre = total / m
    var = max(0.0, (squares + 1) / m - centre * centre)
    se = math.sqrt(var / m)
    z = z_for(confidence)
    return {"n": n, "mean": total / n, "lo": max(-1.0, centre - z * se), "hi": min(1.0, centre + z * se),
            "p_harm": _N.cdf(centre / se), "mde": (z + POWER_Z) * se, "sd": math.sqrt(var)}


def questions_needed(mean: float, sd: float, margin: float, confidence: float) -> int:
    """Questions it takes to show a true difference of `mean` stays within `margin`. 0: no number will do."""
    room = mean + margin
    if room <= 0:
        return 0
    return math.ceil(((z_for(confidence) + POWER_Z) * sd / room) ** 2)


def fisher_drop(a_pass: int, a_n: int, b_pass: int, b_n: int) -> float:
    """Chance of b passing this rarely if both pass equally often (one-sided Fisher exact)."""
    k, total = a_pass + b_pass, math.comb(a_n + b_n, a_pass + b_pass)
    return sum(math.comb(b_n, x) * math.comb(a_n, k - x) for x in range(max(0, k - a_n), b_pass + 1)) / total


def mcnemar(worse: int, better: int) -> float:
    """Exact two-sided test on the questions whose majority verdict flipped."""
    n = worse + better
    if n == 0:
        return 1.0
    return min(1.0, 2 * sum(math.comb(n, x) for x in range(0, min(worse, better) + 1)) / 2 ** n)


def holm(ps: Sequence[float]) -> List[float]:
    """Adjusted p-values: looking at many slices must not make one look bad by chance."""
    order, out, running = sorted(range(len(ps)), key=lambda i: (ps[i], i)), [0.0] * len(ps), 0.0
    for rank, i in enumerate(order):
        running = max(running, min(1.0, (len(ps) - rank) * ps[i]))
        out[i] = running
    return out


def binom_at_least(k: int, n: int, p: float) -> float:
    return sum(math.comb(n, x) * p ** x * (1 - p) ** (n - x) for x in range(k, n + 1))


def weighted_percentile(pairs: Sequence[tuple], q: float) -> float:
    """Nearest rank over (value, weight) pairs."""
    ordered, seen = sorted(pairs), 0.0
    need = q * sum(w for _, w in ordered) - 1e-9
    for value, weight in ordered:
        seen += weight
        if seen >= need:
            return value
    return 0.0


def kappa(tp: int, fp: int, fn: int, tn: int) -> Dict[str, float]:
    """Agreement beyond chance with its 95% interval."""
    n = tp + fp + fn + tn
    if n == 0:
        return {"kappa": 0.0, "lo": 0.0, "hi": 0.0}
    seen = (tp + tn) / n
    chance = ((tp + fp) * (tp + fn) + (fn + tn) * (fp + tn)) / (n * n)
    if chance == 1:
        return {"kappa": 0.0, "lo": 0.0, "hi": 0.0}
    k, half = (seen - chance) / (1 - chance), 1.959963984540054 * math.sqrt(seen * (1 - seen) / n) / (1 - chance)
    return {"kappa": k, "lo": max(-1.0, k - half), "hi": min(1.0, k + half)}
