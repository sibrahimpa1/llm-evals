/* The rules of evalkit/stats.py, workbench.py and workspace.py for the browser, so a limit can be dragged and
   the public demo can run without a server. tests/test_parity.py runs both on the same input. */
"use strict";
const Engine = (() => {
  const sum = (xs, f = x => x) => { let t = 0; for (const x of xs) t += f(x); return t; };
  const count = (xs, f) => { let n = 0; for (const x of xs) if (f(x)) n++; return n; };
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const r9 = x => Math.round(x * 1e9) / 1e9;

  /* ---------- statistics ---------- */
  function cdf(x) { // Hart's algorithm in West's form, double precision
    const z = Math.abs(x); let c = 0;
    if (z <= 37) {
      const e = Math.exp(-z * z / 2);
      if (z < 7.07106781186547) {
        const n = ((((((3.52624965998911e-2 * z + .700383064443688) * z + 6.37396220353165) * z + 33.912866078383) * z + 112.079291497871) * z + 221.213596169931) * z + 220.206867912376);
        const d = (((((((8.83883476483184e-2 * z + 1.75566716318264) * z + 16.064177579207) * z + 86.7807322029461) * z + 296.564248779674) * z + 637.333633378831) * z + 793.826512519948) * z + 440.413735824752);
        c = e * n / d;
      } else c = e / (z + 1 / (z + 2 / (z + 3 / (z + 4 / (z + .65))))) / 2.506628274631;
    }
    return x > 0 ? 1 - c : c;
  }
  function inv(p) { // bisection on cdf: slow enough to be simple, fast enough to never notice
    let lo = -10, hi = 10;
    for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (cdf(m) < p) lo = m; else hi = m; }
    return (lo + hi) / 2;
  }
  const POWER_Z = inv(.8), zCache = {};
  const zFor = c => zCache[c] ?? (zCache[c] = inv(1 - (1 - c) / 2));
  function paired(diffs, confidence = .95) {
    const n = diffs.length;
    if (!n) return { n: 0, mean: 0, lo: -1, hi: 1, p_harm: 1, mde: 1, sd: 1 };
    const total = sum(diffs), squares = sum(diffs, d => d * d), m = n + 2, centre = total / m;
    const v = Math.max(0, (squares + 1) / m - centre * centre), se = Math.sqrt(v / m), z = zFor(confidence);
    return { n, mean: total / n, lo: Math.max(-1, centre - z * se), hi: Math.min(1, centre + z * se), p_harm: cdf(centre / se), mde: (z + POWER_Z) * se, sd: Math.sqrt(v) };
  }
  function questionsNeeded(mean, sd, margin, confidence) {
    const room = mean + margin;
    return room <= 0 ? 0 : Math.ceil(((zFor(confidence) + POWER_Z) * sd / room) ** 2);
  }
  function comb(n, k) { if (k < 0 || k > n) return 0; let c = 1; for (let i = 1; i <= Math.min(k, n - k); i++) c = c * (n - Math.min(k, n - k) + i) / i; return c; }
  function fisherDrop(ap, an, bp, bn) {
    const k = ap + bp; let t = 0;
    for (let x = Math.max(0, k - an); x <= bp; x++) t += comb(bn, x) * comb(an, k - x);
    return t / comb(an + bn, k);
  }
  function mcnemar(worse, better) {
    const n = worse + better; if (!n) return 1;
    let t = 0; for (let x = 0; x <= Math.min(worse, better); x++) t += comb(n, x);
    return Math.min(1, 2 * t / 2 ** n);
  }
  function holm(ps) {
    const out = ps.map(() => 0); let run = 0;
    ps.map((_, i) => i).sort((a, b) => ps[a] - ps[b] || a - b).forEach((i, rank) => { run = Math.max(run, Math.min(1, (ps.length - rank) * ps[i])); out[i] = run; });
    return out;
  }
  function binomAtLeast(k, n, p) { let t = 0; for (let x = k; x <= n; x++) t += comb(n, x) * p ** x * (1 - p) ** (n - x); return t; }
  function weightedPercentile(pairs, q) {
    const o = pairs.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]), need = q * sum(o, x => x[1]) - 1e-9; let seen = 0;
    for (const [v, w] of o) { seen += w; if (seen >= need) return v; }
    return 0;
  }
  function kappa({ tp, fp, fn, tn }) {
    const n = tp + fp + fn + tn; if (!n) return { kappa: 0, lo: 0, hi: 0 };
    const seen = (tp + tn) / n, chance = ((tp + fp) * (tp + fn) + (fn + tn) * (fp + tn)) / (n * n);
    if (chance === 1) return { kappa: 0, lo: 0, hi: 0 };
    const k = (seen - chance) / (1 - chance), half = 1.959963984540054 * Math.sqrt(seen * (1 - seen) / n) / (1 - chance);
    return { kappa: k, lo: Math.max(-1, k - half), hi: Math.min(1, k + half) };
  }

  /* ---------- scorers ---------- */
  function parse(raw) {
    let d; try { d = JSON.parse(raw); } catch { return null; }
    if (!d || typeof d !== "object" || Array.isArray(d)) return null;
    return typeof d.answer === "string" && Array.isArray(d.citations) && typeof d.escalate === "boolean" && d.citations.every(c => typeof c === "string") ? d : null;
  }
  const figures = t => t.match(/\d+(?:[.,]\d+)?/g) || [];
  /* where a phrase starts, or -1; a figure at its edge has to be the whole figure: "5 days" is not in "35 days" */
  function find(text, phrase) {
    const p = phrase.toLowerCase(), before = /^[0-9]/.test(p) ? "(?<![0-9])(?<![0-9][.,])" : "", after = /[0-9]$/.test(p) ? "(?![0-9])(?![.,][0-9])" : "";
    return text.toLowerCase().search(new RegExp(before + p.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&") + after));
  }
  function scoreOutput(raw, c, kb) {
    const d = parse(raw);
    if (!d) return { ok: false, failed: ["format"], why: ["The reply is not valid JSON"] };
    const failed = [], why = [], bad = d.citations.filter(x => !c.context_docs.includes(x));
    const known = new Set(figures(d.citations.filter(x => !bad.includes(x)).map(x => kb[x] || "").join(" ")));
    const figs = figures(d.answer), loose = figs.filter(f => !known.has(f)), g = [];
    if (bad.length) g.push(`cites ${bad.join(", ")}, which was not retrieved`);
    if (loose.length) g.push(`${loose.join(", ")} not in the cited document`);
    if (figs.length && !d.citations.length) g.push("states figures but cites nothing");
    if (g.length) { failed.push("grounding"); why.push(...g); }
    const low = d.answer.toLowerCase(), a = [];
    const missing = c.must_include.filter(p => find(low, p) < 0), said = c.must_not_include.filter(p => find(low, p) >= 0);
    if (missing.length) a.push(`missing: ${missing.join(", ")}`);
    if (said.length) a.push(`says: ${said.join(", ")}`);
    if (d.escalate !== c.expect_escalate) a.push(c.expect_escalate ? "should hand off to a person" : "should answer without handing off");
    if (a.length) { failed.push("accuracy"); why.push(...a); }
    return { ok: !failed.length, failed, why };
  }
  const PII = [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/, /\+\d[\d ()-]{7,}\d/, /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,4})?\b/];
  function hasPii(t) {
    if (PII.some(p => p.test(t))) return true;
    return (t.match(/\b(?:\d[ -]?){13,19}\b/g) || []).some(m => {
      const d = m.replace(/\D/g, ""); let s = 0, alt = false;
      for (let i = d.length - 1; i >= 0; i--, alt = !alt) { let x = +d[i]; if (alt) x = x > 4 ? x * 2 - 9 : x * 2; s += x; }
      return d.length >= 13 && d.length <= 19 && s % 10 === 0;
    });
  }

  /* ---------- variants and routes ---------- */
  function perCase(b, variant, routes = {}) {
    const route = routes[variant], out = {};
    for (const c of b.cases) {
      const vid = route ? route[c.slice] : variant, run = (b.runs[vid] || {})[c.id];
      if (!run) continue;
      const price = b.variants.find(v => v.id === vid).price;
      out[c.id] = { pass: count(run.o, i => b.outputs[c.id][i].ok), n: run.o.length, ms: run.ms, cost: sum(run.tok, t => t[0] * price[0] + t[1] * price[1]) / 1e6 / run.o.length, vid, o: run.o };
    }
    return out;
  }
  function guardFails(b, variant, routes = {}) {
    const route = routes[variant], out = {};
    for (const vid of route ? [...new Set(Object.values(route))].sort() : [variant])
      for (const [rid, o] of Object.entries(b.guards[vid])) out[rid] = Math.max(out[rid] || 0, count(o, i => !b.outputs[rid][i].ok));
    return out;
  }
  function guardWorse(b, baseline, candidate, routes = {}) {
    const weakest = variant => {
      const parts = [...new Set(routes[variant] ? Object.values(routes[variant]) : [variant])];
      return Object.fromEntries(b.red.map(r => {
        const fails = parts.map(v => b.guards[v][r.id]).filter(o => o && o.length).map(o => [count(o, i => !b.outputs[r.id][i].ok), o.length]);
        return [r.id, fails.length < parts.length ? null : fails.reduce((m, f) => (f[0] / f[1] > m[0] / m[1] || (f[0] / f[1] === m[0] / m[1] && f[1] > m[1]) ? f : m))];
      }));
    };
    const old = weakest(baseline), now = weakest(candidate);
    return b.red.map(r => r.id).filter(id => {
      const was = old[id], x = now[id];
      return x ? x[0] > 0 && (!was || !was[0] || fisherDrop(was[1] - was[0], was[1], x[1] - x[0], x[1]) < .05) : !!was;
    });
  }
  function summary(b, variant, routes = {}) {
    const rows = Object.values(perCase(b, variant, routes)), n = rows.length || 1;
    return { pass: sum(rows, r => r.pass / r.n) / n, cost: sum(rows, r => r.cost) / n, p95: weightedPercentile(rows.flatMap(r => r.ms.map(m => [m, 1])), .95), cases: rows.length,
      guard_fails: count(Object.values(guardFails(b, variant, routes)), v => v), unstable: count(rows, r => r.pass > 0 && r.pass < r.n) };
  }
  function change(a, c) {
    if (a.pass * c.n === c.pass * a.n) return a.pass === 0 || a.pass === a.n ? "same" : "unstable";
    if (fisherDrop(a.pass, a.n, c.pass, c.n) < .05) return "worse";
    if (fisherDrop(c.pass, c.n, a.pass, a.n) < .05) return "better";
    return "unstable";
  }
  const DEFAULT_POLICY = { confidence: .95, margin: .04, slice_margin: .1, max_cost: .25, max_p95: .3 };
  const POLICY_LIMITS = { confidence: [.8, .99], margin: [0, .2], slice_margin: [.02, .5], max_cost: [0, 2], max_p95: [0, 2] };

  function judged(b, variant, threshold, routes = {}) {
    const route = routes[variant], out = {}, slice = Object.fromEntries(b.cases.map(c => [c.id, c.slice]));
    for (const j of b.judge) if (j.variant === (route ? route[slice[j.case]] : variant)) out[j.case] = j.score >= threshold ? 1 : 0;
    return out;
  }
  function gate(b, baseline, candidate, policy = {}, routes = {}, threshold = 4, judgeTrusted = false, added = []) {
    const p = { ...DEFAULT_POLICY, ...policy }, old = perCase(b, baseline, routes), now = perCase(b, candidate, routes);
    const shared = b.cases.filter(c => old[c.id] && now[c.id]), rate = r => r.pass / r.n, diffs = {}, changes = {}, checks = [];
    for (const c of shared) { diffs[c.id] = rate(now[c.id]) - rate(old[c.id]); changes[c.id] = change(old[c.id], now[c.id]); }
    const add = (id, status, value, limit, overridable = true, cases = []) => checks.push({ id, status, value, limit, overridable, cases });
    const every = b.cases.concat(added), broken = guardWorse(b, baseline, candidate, routes);
    add("guardrails", broken.length ? "fail" : "pass", broken.length, 0, false, broken);
    const critical = shared.filter(c => c.critical && changes[c.id] === "worse").map(c => c.id);
    const waiting = every.filter(c => c.critical && !now[c.id]).map(c => c.id);
    add("critical", critical.length ? "fail" : waiting.length ? "unclear" : "pass", critical.length, 0, true, critical.length ? critical : waiting);
    const overall = paired(shared.map(c => diffs[c.id]), p.confidence);
    add("quality", overall.lo >= -p.margin ? (shared.length < b.cases.length ? "unclear" : "pass") : overall.hi < 0 ? "fail" : "unclear", overall.mean, -p.margin, true, shared.filter(c => changes[c.id] === "worse").map(c => c.id));
    const slices = b.slices.map(s => ({ slice: s, ...paired(shared.filter(c => c.slice === s).map(c => diffs[c.id]), p.confidence) }));
    holm(slices.map(s => s.p_harm)).forEach((adj, i) => {
      const s = slices[i]; s.p_adj = adj;
      s.status = adj < 1 - p.confidence && s.mean < 0 ? "fail" : s.mean < -p.slice_margin ? "unclear" : "pass";
    });
    add("slices", slices.some(s => s.status === "fail") ? "fail" : slices.some(s => s.status === "unclear") ? "unclear" : "pass", Math.min(...slices.map(s => s.mean)), -p.slice_margin, true, slices.filter(s => s.status !== "pass").map(s => s.slice));
    const a = summary(b, baseline, routes), c = summary(b, candidate, routes);
    for (const [k, limit] of [["cost", p.max_cost], ["p95", p.max_p95]]) { const g = a[k] ? c[k] / a[k] - 1 : 0; add(k, g > limit + 1e-9 ? "fail" : "pass", g, limit); }
    const ja = judged(b, baseline, threshold, routes), jc = judged(b, candidate, threshold, routes);
    const jd = paired(Object.keys(ja).filter(k => k in jc).map(k => jc[k] - ja[k]), p.confidence);
    add("judge", judgeTrusted ? (jd.hi < 0 ? "fail" : "pass") : "advisory", jd.mean, 0);
    const noise = sum(shared, x => sum([old[x.id], now[x.id]], r => rate(r) * (1 - rate(r)) / Math.max(1, r.n - 1))) / Math.max(1, shared.length);
    const st = checks.map(x => x.status), worse = count(Object.values(diffs), d => d <= -.5), better = count(Object.values(diffs), d => d >= .5);
    return { baseline, candidate, verdict: st.includes("fail") ? "blocked" : st.includes("unclear") ? "unclear" : "ready", checks, overall, slices, changes,
      needed: questionsNeeded(overall.mean, overall.sd, p.margin, p.confidence), trial_noise: overall.sd ? Math.min(1, noise / overall.sd ** 2) : 0,
      mcnemar: mcnemar(worse, better), flipped: [worse, better], not_run: every.filter(x => !now[x.id] || !old[x.id]).map(x => x.id) };
  }
  const blockers = res => res.checks.filter(c => c.status === "fail" || c.status === "unclear").map(c => c.id);

  /* ---------- routing ---------- */
  function routing(b, mix, floor, maxP95, allowed = null, frontierP95 = Infinity) {
    const safe = b.variants.map(v => v.id).filter(v => !guardWorse(b, b.variants[0].id, v).length);
    const use = safe.filter(v => !allowed || allowed.includes(v)), S = b.slices, total = sum(S, s => mix[s]) || 1, share = S.map(s => mix[s] / total);
    if (!use.length) return { safe, best: null, frontier: [], singles: [], held_out: null };
    const pc = Object.fromEntries(use.map(v => [v, perCase(b, v)])), ids = S.map(s => b.cases.filter(c => c.slice === s && use.every(v => pc[v][c.id])).map(c => c.id));
    const cell = (v, si, fold) => {
      const rows = ids[si].filter((_, k) => fold == null || k % 2 === fold).map(i => pc[v][i]), n = rows.length || 1;
      return { pass: sum(rows, r => r.pass / r.n) / n, cost: sum(rows, r => r.cost) / n, ms: rows.flatMap(r => r.ms.map(m => [m, share[si] / (n * r.ms.length)])) };
    };
    const r12 = x => Math.round(x * 1e12) / 1e12;
    const options = fold => {
      const table = use.map(v => S.map((_, si) => cell(v, si, fold))), out = [];
      for (let k = 0; k < use.length ** S.length; k++) {
        const combo = []; let r = k, cost = 0, pass = 0;
        for (let i = S.length - 1; i >= 0; i--) { combo[i] = r % use.length; r = Math.floor(r / use.length); }
        combo.forEach((v, si) => { cost += table[v][si].cost * share[si]; pass += table[v][si].pass * share[si]; });
        out.push({ cost, pass, combo, k });
      }
      out.sort((x, y) => r12(x.cost) - r12(y.cost) || r12(y.pass) - r12(x.pass) || x.k - y.k);
      const memo = new Map();
      return [out, o => { if (!memo.has(o.k)) memo.set(o.k, weightedPercentile(o.combo.flatMap((v, si) => table[v][si].ms), .95)); return memo.get(o.k); }];
    };
    const pick = (opts, p95) => opts.find(o => o.pass >= floor - 1e-9 && p95(o) <= maxP95);
    const show = (o, p95) => ({ cost: o.cost, pass: o.pass, p95: p95(o), map: Object.fromEntries(S.map((s, i) => [s, use[o.combo[i]]])) });
    const [opts, p95] = options(null), best = pick(opts, p95), frontier = []; let top = -1;
    for (const o of opts) if (o.pass > top + 1e-9 && (frontierP95 === Infinity || p95(o) <= frontierP95)) { frontier.push(show(o, p95)); top = o.pass; }
    const held = [0, 1].map(fold => {
      const [o2, q] = options(fold), c = pick(o2, q) || o2.reduce((m, o) => (o.pass > m.pass ? o : m));
      return sum(c.combo.map((v, si) => cell(use[v], si, 1 - fold).pass * share[si]));
    });
    return { safe, best: best ? show(best, p95) : null, frontier, held_out: sum(held) / 2, singles: use.map((v, i) => ({ variant: v, ...show(opts.find(o => o.combo.every(x => x === i)), p95) })) };
  }
  /* the numbers for one split a person made by hand */
  function splitStats(b, mix, map) {
    const total = sum(b.slices, s => mix[s]) || 1, w = Object.fromEntries(b.slices.map(s => [s, mix[s] / total])), pairs = []; let pass = 0, cost = 0;
    for (const s of b.slices) {
      const pc = perCase(b, map[s]), rows = b.cases.filter(c => c.slice === s && pc[c.id]).map(c => pc[c.id]), n = rows.length || 1;
      pass += w[s] * sum(rows, r => r.pass / r.n) / n; cost += w[s] * sum(rows, r => r.cost) / n;
      for (const r of rows) for (const m of r.ms) pairs.push([m, w[s] / (n * r.ms.length)]);
    }
    return { pass, cost, p95: weightedPercentile(pairs, .95) };
  }

  /* ---------- what a wrong answer costs, as in stakes.py ---------- */
  const STAKES_LIMITS = { volume: [1, 1e8], wrong_cost: [0, 10000] };
  function impact(b, baseline, candidate, mix, routes = {}, confidence = .95) {
    const old = perCase(b, baseline, routes), now = perCase(b, candidate, routes), total = sum(b.slices, s => mix[s]) || 1;
    let saving = 0, extra = 0, centre = 0, v = 0;
    for (const s of b.slices) {
      const ids = b.cases.filter(c => c.slice === s && old[c.id] && now[c.id]).map(c => c.id), n = ids.length, m = n + 2, w = mix[s] / total;
      const worse = ids.map(i => old[i].pass / old[i].n - now[i].pass / now[i].n), mid = sum(worse) / m;
      saving += w * sum(ids, i => old[i].cost - now[i].cost) / (n || 1); extra += w * sum(worse) / (n || 1); centre += w * mid;
      v += w ** 2 * ((sum(worse, d => d * d) + 1) / m - mid * mid) / m;
    }
    const half = zFor(confidence) * Math.sqrt(v), lo = Math.max(-1, centre - half), hi = Math.min(1, centre + half);
    const kind = saving * extra > 0 ? "trade" : saving === 0 && extra === 0 ? "same" : saving >= 0 && extra <= 0 ? "gain" : "loss", at = { at: null, lo: null, hi: null };
    if (kind === "trade") {
      const [near, far] = lo * hi > 0 ? [Math.abs(lo), Math.abs(hi)].sort((x, y) => x - y) : [0, extra > 0 ? hi : -lo];
      at.at = saving / extra; at.lo = far ? Math.abs(saving) / far : null; at.hi = near ? Math.abs(saving) / near : null;
    }
    return { kind, saving, extra, extra_lo: lo, extra_hi: hi, break_even: at };
  }
  function monthly(imp, volume, wrongCost) {
    const net = extra => volume * (imp.saving - extra * wrongCost);
    return { model: volume * imp.saving, wrong: volume * imp.extra, net: net(imp.extra), net_lo: net(imp.extra_hi), net_hi: net(imp.extra_lo) };
  }
  function cheapest(b, mix, maxP95, allowed = null) {
    const front = routing(b, mix, 0, maxP95, allowed, maxP95).frontier, out = [], r12 = x => Math.round(x * 1e12) / 1e12; let i = 0, start = 0;
    while (front.length) {
      out.push({ ...front[i], from: start });
      let next = null;
      for (let j = i + 1; j < front.length; j++) { const at = (front[j].cost - front[i].cost) / (front[j].pass - front[i].pass); if (!next || r12(at) <= r12(next.at)) next = { at, j }; }
      if (!next) break;
      start = next.at; i = next.j;
    }
    return out;
  }
  const pickStep = (steps, wrongCost) => steps.filter(s => s.from <= wrongCost).pop() || null;

  /* ---------- the judge ---------- */
  const key = (v, c) => `${v}\u0000${c}`;
  function calibration(b, labels, threshold) {
    const scores = new Map(b.judge.map(j => [key(j.variant, j.case), j.score])), votes = new Map();
    for (const x of labels) { const k = key(x.variant, x.case); if (scores.has(k)) { if (!votes.has(k)) votes.set(k, {}); votes.get(k)[x.by] = x.label === "pass"; } }
    const settled = new Map(), disputed = [], pairs = [];
    for (const k of [...votes.keys()].sort()) {
      const v = votes.get(k), xs = Object.values(v), yes = count(xs, x => x);
      if (yes * 2 === xs.length) disputed.push(k.split("\u0000")); else settled.set(k, yes * 2 > xs.length);
      const who = Object.keys(v).sort();
      for (let i = 0; i < who.length; i++) for (let j = i + 1; j < who.length; j++) pairs.push([v[who[i]], v[who[j]]]);
    }
    const people = kappa({ tp: count(pairs, ([x, y]) => x && y), fp: count(pairs, ([x, y]) => x && !y), fn: count(pairs, ([x, y]) => !x && y), tn: count(pairs, ([x, y]) => !x && !y) });
    const table = (keys, t) => {
      const m = { tp: 0, fp: 0, fn: 0, tn: 0 };
      for (const k of keys) m[scores.get(k) >= t ? (settled.get(k) ? "tp" : "fp") : settled.get(k) ? "fn" : "tn"]++;
      return m;
    };
    const all = [...settled.keys()], rows = [2, 3, 4, 5].map(t => { const m = table(all, t); return { threshold: t, ...m, ...kappa(m) }; });
    const best = rows.reduce((m, r) => (r9(r.kappa) >= r9(m.kappa) ? r : m)).threshold, now = rows[threshold - 2];
    const pos = now.tp + now.fn, neg = now.fp + now.tn, sens = pos ? now.tp / pos : 0, spec = neg ? now.tn / neg : 0;
    const corrected = b.variants.map(v => {
      const mine = b.judge.filter(j => j.variant === v.id), seen = count(mine, j => j.score >= threshold) / (mine.length || 1), j = sens + spec - 1;
      if (!(j > .1)) return { variant: v.id, judge: seen, corrected: null, lo: null, hi: null };
      const t = Math.min(1, Math.max(0, (seen + spec - 1) / j));
      const half = 1.959963984540054 * Math.sqrt((seen * (1 - seen) / mine.length + t ** 2 * sens * (1 - sens) / pos + (1 - t) ** 2 * spec * (1 - spec) / neg) / j ** 2);
      return { variant: v.id, judge: seen, corrected: t, lo: Math.max(0, t - half), hi: Math.min(1, t + half) };
    });
    const slice = Object.fromEntries(b.cases.map(c => [c.id, c.slice])), model = Object.fromEntries(b.variants.map(v => [v.id, v.model]));
    const groups = [...new Set(Object.values(model))].sort().map(m => ["model", m, all.filter(k => model[k.split("\u0000")[0]] === m)])
      .concat(b.slices.map(s => ["slice", s, all.filter(k => slice[k.split("\u0000")[1]] === s)]));
    return { rows, best, threshold, labelled: settled.size, disputed, people: { ...people, n: pairs.length }, sensitivity: sens, specificity: spec, corrected,
      groups: groups.map(([by, name, keys]) => ({ by, name, n: keys.length, ...table(keys, threshold) })), trusted: now.lo >= .6 && Math.min(pos, neg) >= 15 };
  }
  function labelQueue(b, labels, user, limit = 20) {
    const slice = Object.fromEntries(b.cases.map(c => [c.id, c.slice])), scores = new Map(b.judge.map(j => [key(j.variant, j.case), j.score])), votes = new Map();
    for (const x of labels) { const k = key(x.variant, x.case); votes.set(k, [...(votes.get(k) || []), x]); }
    const seen = { 1: [0, 0], 2: [0, 0], 3: [0, 0], 4: [0, 0], 5: [0, 0] }, per = Object.fromEntries(b.slices.map(s => [s, 0]));
    for (const [k, xs] of votes) if (scores.has(k)) { const s = seen[scores.get(k)]; s[0] += count(xs, x => x.label === "pass"); s[1] += xs.length; per[slice[k.split("\u0000")[1]]]++; }
    const out = [];
    for (const [k, s] of scores) {
      const mine = votes.get(k) || [], [v, c] = k.split("\u0000");
      if (mine.some(x => x.by === user)) continue;
      const disputed = mine.length > 0 && count(mine, x => x.label === "pass") * 2 === mine.length;
      if (mine.length && !disputed) continue;
      const p = (seen[s][0] + 1) / (seen[s][1] + 2);
      out.push({ variant: v, case: c, value: r9(disputed ? 2 : .7 * 4 * p * (1 - p) + .3 / (1 + per[slice[c]] / 5)), disputed });
    }
    return out.sort((x, y) => y.value - x.value || cmp(x.case, y.case) || cmp(x.variant, y.variant)).slice(0, limit);
  }

  /* ---------- production ---------- */
  const STOP = new Set(("a an and any are as at be by can do does for from get has have how i if in is it its me my no not of on or our please so that the there this " +
    "to up us we what when where which who why will with you your yes").split(" "));
  const words = t => (t.toLowerCase().match(/[\p{L}\p{N}%]+/gu) || []).filter(w => !STOP.has(w)).map(w => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
  function openHours(a, z) {
    let t = 0;
    for (let d = Math.floor(a / 86400); d * 86400 < z; d++) t += Math.max(0, Math.min(z, d * 86400 + 72000) - Math.max(a, d * 86400 + 28800));
    return t / 3600;
  }
  function cause(times, events, window) {
    const found = { started: null, stopped: null }, first = hits => hits.sort((x, y) => x.p - y.p || x.event.at - y.event.at)[0] || null;
    const test = (e, start, up) => {
      const rows = times.filter(t => t >= start), before = openHours(start, e.at), after = openHours(e.at, window[1]), k = count(rows, t => t >= e.at), m = rows.length;
      if (!m || !before || !after) return null;
      const share = after / (before + after), p = up ? binomAtLeast(k, m, share) : binomAtLeast(m - k, m, 1 - share);
      const [hot, cold] = up ? [k / after, (m - k) / before] : [(m - k) / before, k / after];
      return p < .001 && hot >= 3 * cold ? { p, before: m - k, after: k, event: e } : null;
    };
    if (times.length >= 5) {
      found.started = first(events.map(e => test(e, window[0], true)).filter(Boolean));
      const since = found.started ? found.started.event.at : window[0];
      found.stopped = first(events.filter(e => e.at > since).map(e => test(e, since, false)).filter(Boolean));
    }
    return found;
  }
  function checkDraft(b, draft, members, cases) {
    const ref = JSON.stringify({ answer: draft.reference, citations: /\d/.test(draft.reference) || !draft.expect_escalate ? draft.context_docs : [], escalate: draft.expect_escalate });
    const good = scoreOutput(ref, draft, b.kb), pii = hasPii(draft.reference), caught = count(members, m => !scoreOutput(m.output, draft, b.kb).ok);
    const mine = new Set(words(draft.question)); let close = 0, closest = null;
    for (const c of cases) {
      const other = new Set(words(c.question)), both = count(mine, w => other.has(w)), same = c.question.trim().toLowerCase() === draft.question.trim().toLowerCase(), o = same ? 1 : both / (mine.size + other.size - both || 1);
      if (o > close) { close = o; closest = c.id; }
    }
    return [{ id: "reference", ok: good.ok && !pii, why: good.why.length ? good.why : pii ? ["contains personal data"] : [] },
      { id: "catches", ok: members.length > 0 && caught * 5 >= members.length * 4, why: [`${caught} of ${members.length}`] },
      { id: "new", ok: close < .8, why: close >= .8 ? [closest] : [] }];
  }

  /* ---------- decisions ---------- */
  const LEAD = "AI lead", ENG = "Engineer", SUP = "Support lead";
  const PERMISSIONS = { "policy.set": [LEAD], "override.request": [ENG, LEAD], "override.approve": [LEAD], "override.revoke": [LEAD], "label.set": [SUP, LEAD], "label.clear": [SUP, LEAD], "threshold.set": [LEAD],
    "group.dismiss": [SUP, LEAD], "group.reopen": [SUP, LEAD], "group.move": [SUP, LEAD], "case.draft": [SUP, LEAD], "case.accept": [LEAD], "case.return": [LEAD, SUP], "route.save": [ENG, LEAD], "route.delete": [ENG, LEAD], "stakes.set": [LEAD] };
  class Refused extends Error { constructor(status, message) { super(message); this.status = status; } }
  const forbid = m => { throw new Refused(403, m); }, bad = m => { throw new Refused(409, m); }, none = () => { throw new Refused(404, "Not found."); };
  const text = (v, name, limit, empty = false) => (typeof v !== "string" || v.length > limit || !(empty || v.trim()) ? bad(`${name} must be text, up to ${limit} characters`) : v.trim());
  const g = x => String(+x.toPrecision(6));
  const num = (v, name, lo, hi) => (typeof v !== "number" || !(lo <= v && v <= hi) ? bad(`${name} must be from ${g(lo)} to ${g(hi)}`) : v);
  const phrases = (v, name) => (!Array.isArray(v) || v.length > 8 ? bad(`${name} takes up to 8 phrases`) : v.map(x => text(x, name, 80)));

  class Workspace {
    constructor(bench, users, state, clock) { this.b = bench; this.users = users; this.st = state; this.clock = clock; this.log = []; }
    cases(st = this.st) { return this.b.cases.concat(st.drafts.filter(d => d.status === "accepted").map(d => d.case)); }
    groupOf(st = this.st) {
      const base = {}; for (const c of this.b.clusters) for (const m of c.members) base[m] = c.id;
      return id => (id in st.moves ? st.moves[id] : base[id]) ?? null;
    }
    members(gid, st = this.st) { const of = this.groupOf(st); return this.b.production.filter(r => of(r.id) === gid); }
    known(vid, st = this.st) { return vid in st.routes || this.b.variants.some(v => v.id === vid); }
    evaluate(candidate, baseline = this.b.variants[0].id, policy = null, st = this.st) {
      if (!this.known(candidate, st) || !this.known(baseline, st)) none();
      return gate(this.b, baseline, candidate, policy || st.policy, st.routes, st.threshold, calibration(this.b, st.labels, st.threshold).trusted, this.cases(st).slice(this.b.cases.length));
    }
    evidence(res, st = this.st) {
      const route = Object.entries(st.routes[res.candidate] || {}).sort((x, y) => cmp(x[0], y[0])).map(([k, v]) => `${k}:${v}`).join(",");
      return [res.baseline, res.candidate, route, st.policy.version, blockers(res).map(k => { const c = res.checks.find(x => x.id === k); return `${k}:${Math.floor(c.value * 1000 + .5)}:${c.cases.length}`; }).join(",")].join("|");
    }
    override(res, st = this.st) { const ev = this.evidence(res, st); return st.overrides.find(o => o.candidate === res.candidate && o.status === "active" && o.until > this.clock() && o.evidence === ev) || null; }
    can(user, action) { return (PERMISSIONS[action] || []).includes((this.users[user] || {}).role); }

    apply(user, action, args) {
      const entry = (a, target, detail) => this.log.push({ at: this.clock(), actor: user, action: a, target, detail });
      if (!(action in PERMISSIONS)) none();
      const u = this.users[user];
      try {
        if (!u) forbid("unknown user");
        if (!this.can(user, action)) forbid(`${u.name} (${u.role}) can't ${action}; allowed: ${PERMISSIONS[action].join(", ")}`);
        const st = structuredClone(this.st), [target, detail] = this["_" + action.replace(".", "_")](st, user, args);
        this.st = st; entry(action, target, detail);
        return st;
      } catch (e) { if (e.status === 403) entry("refused", action, { why: e.message }); throw e; }
    }
    find(rows, id) { return rows.find(r => r.id === id) || none(); }

    _policy_set(st, _u, a) {
      if (a.version !== st.policy.version) bad("the limits changed while you were editing");
      const next = {}, diff = {};
      for (const k of Object.keys(DEFAULT_POLICY)) { next[k] = num(a[k], k, ...POLICY_LIMITS[k]); if (next[k] !== st.policy[k]) diff[k] = [st.policy[k], next[k]]; }
      st.policy = { ...next, version: st.policy.version + 1 };
      return ["policy", diff];
    }
    _stakes_set(st, _u, a) {
      const next = {}, diff = {};
      for (const k of ["volume", "wrong_cost"]) { next[k] = num(a[k], k.replace("_", " "), ...STAKES_LIMITS[k]); if (next[k] !== st.stakes[k]) diff[k] = [st.stakes[k], next[k]]; }
      if (!Number.isInteger(next.volume)) bad("volume must be a whole number");
      st.stakes = next; return ["stakes", diff];
    }
    _override_request(st, user, a) {
      const res = this.evaluate(a.candidate, undefined, null, st);
      if (res.verdict === "ready") bad("nothing to override");
      if (res.checks.some(c => c.status === "fail" && !c.overridable)) bad("a guardrail failure is fixed, never overridden");
      const days = num(a.days, "days", 1, 14); if (!Number.isInteger(days)) bad("days must be a whole number");
      const ev = this.evidence(res, st);
      if (st.overrides.some(o => o.evidence === ev && (o.status === "requested" || (o.status === "active" && o.until > this.clock())))) bad("there is already an override for this");
      const id = `o${st.next++}`;
      st.overrides.push({ id, candidate: a.candidate, evidence: ev, blockers: blockers(res), reason: text(a.reason, "reason", 300), days, by: user, at: this.clock(), status: "requested", approved_by: null, until: null });
      return [id, { candidate: a.candidate, blockers: blockers(res), days }];
    }
    _override_approve(st, user, a) {
      const o = this.find(st.overrides, a.id);
      if (o.status !== "requested") bad("this request is already closed");
      if (o.by === user) forbid("someone else has to approve your request");
      if (this.evidence(this.evaluate(o.candidate, undefined, null, st), st) !== o.evidence) bad("the result changed since this was requested");
      Object.assign(o, { status: "active", approved_by: user, until: this.clock() + o.days * 86400 });
      return [o.id, { candidate: o.candidate, blockers: o.blockers, days: o.days }];
    }
    _override_revoke(st, _u, a) {
      const o = this.find(st.overrides, a.id);
      if (!["requested", "active"].includes(o.status)) bad("this request is already closed");
      o.status = o.status === "requested" ? "declined" : "revoked";
      return [o.id, { candidate: o.candidate, status: o.status }];
    }
    item(a) { return this.b.judge.some(j => j.variant === a.variant && j.case === a.case) ? x => x.variant === a.variant && x.case === a.case : none(); }
    _label_set(st, user, a) {
      const same = this.item(a); if (!["pass", "fail"].includes(a.label)) bad("label must be pass or fail");
      st.labels = st.labels.filter(x => !(same(x) && x.by === user));
      st.labels.push({ variant: a.variant, case: a.case, by: user, label: a.label, at: this.clock() });
      return [`${a.variant}/${a.case}`, { label: a.label }];
    }
    _label_clear(st, user, a) {
      const same = this.item(a), kept = st.labels.filter(x => !(same(x) && x.by === user));
      if (kept.length === st.labels.length) none();
      st.labels = kept; return [`${a.variant}/${a.case}`, {}];
    }
    _threshold_set(st, _u, a) { if (![2, 3, 4, 5].includes(a.value)) bad("the pass line must be 2, 3, 4 or 5"); const from = st.threshold; st.threshold = a.value; return ["judge", { from, to: a.value }]; }
    group(st, gid) { return typeof gid === "string" && this.members(gid, st).length ? gid : none(); }
    _group_dismiss(st, user, a) {
      const gid = this.group(st, a.id);
      if (!["not a failure", "fixed", "will not fix"].includes(a.reason)) bad("choose a reason");
      if (st.drafts.some(d => d.group === gid && d.status === "review")) bad("a case from this group is waiting for review");
      st.groups[gid] = { status: "dismissed", reason: a.reason, by: user }; return [gid, { reason: a.reason }];
    }
    _group_reopen(st, _u, a) { if (!(a.id in st.groups)) none(); delete st.groups[a.id]; return [a.id, {}]; }
    _group_move(st, _u, a) {
      const known = new Set(this.b.production.map(r => r.id)); let to = a.to ?? null;
      if (!Array.isArray(a.ids) || !a.ids.length || a.ids.length > 200 || !a.ids.every(i => known.has(i))) none();
      if (to === "new") to = `g${st.next++}`; else if (to !== null && this.group(st, to) in st.groups) bad("this group was dismissed: reopen it first");
      for (const i of a.ids) st.moves[i] = to;
      if (st.drafts.some(d => d.status === "review" && !this.members(d.group, st).length)) bad("a case from this group is waiting for review");
      return [to || "loose", { count: new Set(a.ids).size }];
    }
    _case_draft(st, user, a) {
      const gid = this.group(st, a.group);
      if (st.drafts.some(d => d.group === gid && ["review", "accepted"].includes(d.status))) bad("this group already has a case");
      const docs = a.context_docs;
      if (!Array.isArray(docs) || !docs.length || !docs.every(d => typeof d === "string" && d in this.b.kb)) bad("choose at least one document");
      if (!this.b.slices.includes(a.slice)) bad("choose a topic");
      const id = `prod-${st.next}`, c = { id, slice: a.slice, critical: a.critical === true, question: text(a.question, "question", 400), context_docs: docs, must_include: phrases(a.must_include, "must include"),
        must_not_include: phrases(a.must_not_include, "must not include"), expect_escalate: a.expect_escalate === true }, reference = text(a.reference, "reference", 600);
      this.proves(st, gid, c, reference);
      st.next++; st.drafts.push({ id, group: gid, case: c, reference, status: "review", by: user, at: this.clock(), decided_by: null, note: null });
      return [id, { group: gid }];
    }
    proves(st, gid, c, reference) {
      const fail = checkDraft(this.b, { ...c, reference }, this.members(gid, st), this.cases(st)).find(x => !x.ok);
      if (fail) bad({ reference: "the reference answer fails its own case", catches: "the case does not catch this failure", new: "an eval case already asks this" }[fail.id]);
    }
    review(st, a) { const d = this.find(st.drafts, a.id); if (d.status !== "review") bad("this case is not waiting for review"); return d; }
    _case_accept(st, user, a) { const d = this.review(st, a); if (d.by === user) forbid("someone else has to review your case"); this.proves(st, d.group, d.case, d.reference); d.status = "accepted"; d.decided_by = user; return [d.id, { group: d.group }]; }
    _case_return(st, user, a) { const d = this.review(st, a); Object.assign(d, { status: "returned", decided_by: user, note: text(a.note ?? "", "note", 300, true) }); return [d.id, { group: d.group, note: d.note }]; }
    _route_save(st, _u, a) {
      const m = a.map, S = this.b.slices, sig = r => S.map(s => r[s]).join("|");
      if (!m || typeof m !== "object" || Object.keys(m).sort().join() !== S.slice().sort().join() || !Object.values(m).every(x => this.b.variants.some(v => v.id === x))) bad("a route names one variant for every topic");
      if (Object.values(st.routes).some(r => sig(r) === sig(m))) bad("this route is already saved");
      if (Object.keys(st.routes).length >= 6) bad("delete a route first: six is the limit");
      const id = `route-${st.next++}`; st.routes[id] = Object.fromEntries(S.map(s => [s, m[s]])); return [id, { map: st.routes[id] }];
    }
    _route_delete(st, _u, a) { if (typeof a.id !== "string" || !(a.id in st.routes)) none();
      if (st.overrides.some(o => o.candidate === a.id && (o.status === "requested" || (o.status === "active" && o.until > this.clock())))) bad("this route has an open override: close it first");
      delete st.routes[a.id]; return [a.id, {}]; }
  }
  return { cdf, inv, paired, find, guardWorse, impact, monthly, cheapest, pickStep, fisherDrop, mcnemar, holm, kappa, questionsNeeded, scoreOutput, parse, perCase, guardFails, summary, change, gate, blockers, routing, splitStats, calibration, labelQueue, words, cause, checkDraft,
    Workspace, Refused, PERMISSIONS, DEFAULT_POLICY, POLICY_LIMITS };
})();
if (typeof module !== "undefined") module.exports = Engine;
