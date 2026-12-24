// Runs web/engine.js on the input tests/test_parity.py sends and prints what it computes.
const E = require("../evalkit/web/engine.js");
const { bench: b, asks, scenario, users, state, now, drafts, finds } = JSON.parse(require("fs").readFileSync(0, "utf8"));
let clock = now;
const ws = new E.Workspace(b, users, state, () => clock), out = {};
out.scores = b.cases.map(c => b.outputs[c.id].map(o => { const s = E.scoreOutput(o.text, c, b.kb); return [s.ok, s.failed]; }));
out.gates = asks.gates.map(([x, y, p, r, t, j]) => E.gate(b, x, y, p, r, t, j));
out.summaries = asks.summaries.map(([v, r]) => E.summary(b, v, r));
out.routing = asks.routing.map(a => E.routing(b, ...a));
out.calibration = [2, 3, 4, 5].map(t => E.calibration(b, b.seed_labels, t));
out.queue = ["maya", "jun"].map(u => E.labelQueue(b, b.seed_labels, u, 600));
out.cause = b.clusters.map(c => E.cause(b.production.filter(r => c.members.includes(r.id)).map(r => r.at), b.events, b.window));
out.drafts = drafts.map(([d, m]) => E.checkDraft(b, d, b.production.filter(r => m.includes(r.id)), b.cases).map(x => x.ok));
out.steps = scenario.map(([user, action, args, wait]) => {
  clock += wait || 0;
  try { ws.apply(user, action, args); return ["ok", structuredClone(ws.st)]; } catch (e) { if (!e.status) throw e; return [e.status, e.message]; }
});
out.impact = asks.impact.map(a => E.impact(b, ...a));
out.monthly = out.impact.map(i => E.monthly(i, 4e4, 4));
out.cheapest = asks.cheapest.map(a => E.cheapest(b, ...a));
out.finds = finds.map(([a, p]) => E.find(a, p) >= 0);
console.log(JSON.stringify(out));
