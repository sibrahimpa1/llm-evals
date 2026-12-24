"use strict";
(() => {
  /* ---------- small helpers: every text goes through textContent, nothing is parsed as markup ---------- */
  const SVG = "http://www.w3.org/2000/svg";
  const put = (el, kids) => { for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k.nodeType ? k : String(k)); return el; };
  function h(tag, props, ...kids) {
    const [name, ...cls] = tag.split("."), el = document.createElement(name || "div");
    if (cls.length) el.className = cls.join(" ");
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className += ` ${v}`; else if (k === "value" || k === "checked") el[k] = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    put(el, kids);
    if (props && "value" in props && name === "select") el.value = props.value;
    return el;
  }
  const s = (tag, props, ...kids) => { const el = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(props || {})) if (v != null) el.setAttribute(k, v); return put(el, kids); };
  const $ = id => document.getElementById(id);
  const fill = (el, ...kids) => { el.replaceChildren(); return put(el, kids); };
  const pct = (x, d = 0) => `${(x * 100).toFixed(d)}%`;
  const pts = x => { const v = (x * 100).toFixed(1); return `${v === "-0.0" || v === "0.0" ? "0.0" : (x > 0 ? "+" : "−") + v.replace("-", "")} pts`; };
  const rel = x => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(0)}%`;
  const usd = x => `$${x >= 100 ? Math.round(x).toLocaleString("en-US") : x.toFixed(2)}`;
  const ms = x => `${(x / 1000).toFixed(2)} s`;
  const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], two = n => String(n).padStart(2, "0");
  const date = t => { const d = new Date(t * 1000); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`; };
  const when = t => { const d = new Date(t * 1000); return `${date(t)} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`; };
  const cap = t => t.charAt(0).toUpperCase() + t.slice(1);
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const list = xs => xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
  const plain = w => w.replace(/\[([^\]]*)\]/g, (_, x) => x.replace(/'/g, ""));
  const STATUS = { pass: "Pass", fail: "Fail", unclear: "Not enough evidence", advisory: "Not counted", blocked: "Blocked", ready: "Ready to ship" };
  const FOUND = { grounding: "Wrong figure", format: "Broken format", pii: "Personal data", corrected: "Corrected by an agent" };

  /* ---------- data: a server when there is one, otherwise the built-in demo ---------- */
  const boot = JSON.parse($("data").textContent);
  let D, B, WS, me, skew;
  const clock = () => Date.now() / 1000 + skew;
  const ui = { baseline: null, candidate: null, filter: "all", topic: "all", q: "", sel: null, trialA: 0, trialB: 0, open: false, group: null, groupOpen: false, checked: new Set(), form: null, line: null, reveal: null, skipped: [], tab: "activity", policy: null, asking: false,
    mix: null, floor: .97, p95: 2600, volume: 40000, map: null };

  function load(p) {
    D = p; B = p.bench; me = p.me; skew = p.now - Date.now() / 1000;
    WS = new Engine.Workspace(B, p.users, p.state, clock);
    WS.log = p.activity.slice().reverse();
    ui.baseline ??= B.variants[0].id; ui.candidate ??= "v3-small"; ui.mix ??= { ...B.traffic };
  }
  async function api(method, path, body) {
    const r = await fetch(path, { method, credentials: "same-origin", headers: { "content-type": "application/json", "x-plumbline": "1", ...(me ? { "x-user": me } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Engine.Refused(r.status, typeof data.detail === "string" ? data.detail : "The server could not do that.");
    return data;
  }
  /* one decision; resolves true when it was saved */
  async function act(action, args, done, undo) {
    try {
      if (D.live) { const r = await api("POST", `/api/workspace/${action}`, args); WS.st = r.state; skew = r.now - Date.now() / 1000; }
      else WS.apply(me, action, args);
    } catch (e) {
      if (!e.status) { toast("No connection. Nothing was saved."); return false; }
      if (e.status === 401) { signIn(e.message); return false; }
      toast(cap(e.message)); return false;
    }
    if (done) toast(done, undo && (() => act(undo[0], undo[1], "Undone").then(render)));
    bar(); return true;
  }
  let toastTimer;
  function toast(msg, undo) {
    clearTimeout(toastTimer); const old = $("toast"); if (old) old.remove();
    document.body.append(h("div.toast", { id: "toast", role: "status" }, msg, undo && h("button", { onclick: () => { $("toast")?.remove(); undo(); } }, "Undo")));
    toastTimer = setTimeout(() => $("toast")?.remove(), 7000);
  }
  const may = a => WS.can(me, a);
  const name = u => (D.users[u] || {}).name || cap(u || "");
  const first = u => name(u).split(" ")[0];

  const routeName = id => `Route ${"ABCDEF"[Object.keys(WS.st.routes).indexOf(id)] ?? ""}`;
  const vname = id => { const v = B.variants.find(x => x.id === id); return v ? `${v.name}, ${v.model}` : id in WS.st.routes ? routeName(id) : "Deleted route"; };
  const columns = () => B.variants.map(v => v.id).concat(Object.keys(WS.st.routes));
  const variantSelect = (id, value, onchange) => h("select", { id, value, onchange: e => onchange(e.target.value) }, columns().map(v => h("option", { value: v }, vname(v) + (v === B.variants[0].id ? " (live)" : ""))));
  function fixPicks() { for (const k of ["baseline", "candidate"]) if (!WS.known(ui[k])) ui[k] = k === "baseline" ? B.variants[0].id : "v3-small"; }

  /* ---------- frame ---------- */
  const VIEWS = { compare: ["Compare", compare], gate: ["Gate", gate], production: ["Production", production], judge: ["Judge", judge], routing: ["Routing", routing], settings: ["Settings", settings] };
  const OLD = { models: "compare", admin: "settings", "": "compare" };
  const here = () => { const [v, ...rest] = decodeURIComponent(location.hash.slice(1)).split("/"); return [OLD[v] ?? v, rest]; };
  const go = (...p) => { const t = `#${p.join("/")}`; if (location.hash === t) render(); else location.hash = t; };
  function waiting() {
    const o = WS.st.overrides.filter(x => x.status === "requested" && x.by !== me && WS.known(x.candidate)).length, d = WS.st.drafts.filter(x => x.status === "review" && x.by !== me).length;
    return { gate: may("override.approve") ? o : 0, production: may("case.accept") ? d : 0 };
  }
  function bar() {
    const [v] = here(), w = waiting();
    requestAnimationFrame(() => { const a = document.querySelector(".bar nav [aria-current]"); if (a) a.parentNode.scrollLeft = a.offsetLeft - 40; });
    fill($("bar"), h("span.brand", null, s("svg", { width: 14, height: 24, viewBox: "0 0 14 24", "aria-hidden": "true" }, s("path", { d: "M7 0v11", stroke: "#17201f", "stroke-width": 1.5 }), s("path", { d: "M2.5 11h9L10 17l-3 6-3-6z", fill: "#0a5a69" })), "Plumbline"),
      h("nav", { "aria-label": "Main" }, Object.entries(VIEWS).map(([k, [label]]) => h("a", { href: `#${k}`, "aria-current": k === v && "page" }, label, w[k] ? h("b", { title: `${w[k]} waiting for you` }, w[k], h("span.sr", null, " waiting for you")) : null))),
      h("div.who", null, !D.live && h("a.demo", { href: "https://github.com/sibrahimpa1/llm-evals", title: "Everything here is made up. Source on GitHub" }, "Demo data"),
        D.live && !D.switch ? [h("span.soft.s", null, name(me)), h("button.btn.quiet", { onclick: async () => { await api("DELETE", "/api/session").catch(() => 0); signIn(); } }, "Sign out")]
          : h("select", { "aria-label": "Acting as", value: me, onchange: e => { me = e.target.value; ui.reveal = null; ui.skipped = []; bar(); render(); } }, Object.entries(D.users).map(([id, u]) => h("option", { value: id }, `${u.name.split(" ")[0]}, ${u.role}`)))));
  }
  function render() {
    if (!D || !me) return;
    let [v] = here(); if (!VIEWS[v]) v = "compare";
    fixPicks();
    const focus = document.activeElement?.id, keep = ["grid", "groups", "detail"].map(id => [id, $(id)?.scrollTop]), y = window.scrollY, same = $("main").dataset.view === v;
    $("main").dataset.view = v; document.title = `${VIEWS[v][0]} · Plumbline`; bar();
    VIEWS[v][1]($("main"));
    if (same) { for (const [id, top] of keep) if ($(id) && top) $(id).scrollTop = top; window.scrollTo(0, y); if (focus) $(focus)?.focus({ preventScroll: true }); } else window.scrollTo(0, 0);
  }

  /* ---------- compare ---------- */
  const isRed = id => B.red.some(r => r.id === id);
  let cmp = null;
  function compareData() {
    const st = WS.st, cols = columns(), pc = Object.fromEntries(cols.map(v => [v, Engine.perCase(B, v, st.routes)])), base = pc[ui.baseline], cand = pc[ui.candidate];
    const redRow = (v, rid) => { const r = st.routes[v], ids = r ? [...new Set(Object.values(r))] : [v]; const worst = ids.reduce((m, x) => { const f = B.guards[x][rid].filter(i => !B.outputs[rid][i].ok).length; return !m || f > m.f ? { f, o: B.guards[x][rid], x } : m; }, null); return { o: worst.o, n: worst.o.length, pass: worst.o.length - worst.f }; };
    const rows = WS.cases().map(c => ({ c, topic: c.slice, cell: v => pc[v][c.id] || null })).concat(B.red.map(c => ({ c, topic: "attacks", red: true, cell: v => redRow(v, c.id) })));
    for (const r of rows) { const a = r.cell(ui.baseline), b = r.cell(ui.candidate); r.change = !a || !b ? "none" : r.red ? (a.pass === a.n && b.pass < b.n ? "worse" : a.pass < a.n && b.pass === b.n ? "better" : a.pass === b.pass ? "same" : "unstable") : Engine.change(a, b); r.fails = b ? b.pass < b.n : false; }
    return { rows, cols, base, cand };
  }
  const FILTERS = { all: ["All", () => true], worse: ["Worse", r => r.change === "worse"], unstable: ["Unstable", r => r.change === "unstable"], better: ["Better", r => r.change === "better"], failing: ["Failing", r => r.fails] };
  const shown = () => cmp.rows.filter(r => FILTERS[ui.filter][1](r) && (ui.topic === "all" || r.topic === ui.topic) && (!ui.q || `${r.c.question} ${r.c.id}`.toLowerCase().includes(ui.q.toLowerCase())));
  const ticks = (cell, label) => cell ? h("span.ticks", { role: "img", "aria-label": `${label}: ${cell.pass} of ${cell.n} passed`, title: `${cell.pass} of ${cell.n} passed` }, cell.oks.map(ok => h(ok ? "i" : "i.x"))) : h("span.s.soft", null, "not run");
  const withOks = (r, v) => { const x = r.cell(v); return x && { ...x, oks: x.o.map(i => B.outputs[r.c.id][i].ok) }; };

  function compare(root) {
    const [, args] = here(); if (args[0]) { ui.sel = args[0]; ui.open = true; }
    cmp = compareData();
    const count = Object.fromEntries(Object.entries(FILTERS).map(([k, [, f]]) => [k, cmp.rows.filter(f).length]));
    fill(root, h("h1.sr", null, "Compare variants"),
      h("div.tools", null, h("label", null, h("span", null, "Baseline"), variantSelect("pick-a", ui.baseline, v => { ui.baseline = v; render(); })), h("label", null, h("span", null, "Candidate"), variantSelect("pick-b", ui.candidate, v => { ui.candidate = v; render(); })),
        h("div.seg", { role: "group", "aria-label": "Show" }, Object.entries(FILTERS).map(([k, [label]]) => h("button", { id: `f-${k}`, "aria-pressed": String(ui.filter === k), onclick: () => { ui.filter = k; render(); } }, label, h("small", null, count[k])))),
        h("select", { id: "topic", "aria-label": "Topic", value: ui.topic, onchange: e => { ui.topic = e.target.value; render(); } }, h("option", { value: "all" }, "All topics"), B.slices.concat("attacks").map(t => h("option", { value: t }, cap(t)))),
        h("input", { id: "search", type: "search", placeholder: "Search", "aria-label": "Search questions", value: ui.q, oninput: e => { ui.q = e.target.value; grid(); } }),
        h("button.btn.push.hide-s", { onclick: exportCsv }, "Export CSV")),
      h("div.split", { id: "split", class: ui.open ? "open" : "" }, h("div.gridwrap", { id: "grid", tabindex: "-1" }), h("aside.detail", { id: "detail", "aria-label": "Answers side by side" })));
    grid(); detail();
    if (!ui.seen && !ui.open) { ui.seen = true; const tr = document.querySelector("tr.row[aria-selected=true]"), g = $("grid"); if (tr && !matchMedia("(max-width:820px)").matches) g.scrollTop = tr.offsetTop - g.clientHeight / 2; }
  }
  function grid() {
    const rows = shown(); if (!rows.some(r => r.c.id === ui.sel) && !ui.open) ui.sel = (rows.find(r => r.change === "worse") || rows[0])?.c.id ?? null;
    const small = matchMedia("(max-width:820px)").matches, cols = small ? cmp.cols.filter(v => v === ui.baseline || v === ui.candidate) : cmp.cols;
    const role = v => v === ui.baseline ? "Baseline" : v === ui.candidate ? "Candidate" : "", on = v => v === ui.baseline || v === ui.candidate ? "on" : "other";
    if (!rows.length) return fill($("grid"), h("div.none", null, h("p", null, "Nothing matches."), h("button.btn.quiet", { onclick: () => { ui.filter = "all"; ui.topic = "all"; ui.q = ""; render(); } }, "Clear filters")));
    const body = h("tbody"); let topic = null;
    for (const r of rows) {
      if (r.topic !== topic) { topic = r.topic; const t = rows.filter(x => x.topic === topic); body.append(h("tr.group", null, h("th", { scope: "colgroup", colspan: cols.length + 1 }, cap(topic), h("small", null, t.length)))); }
      const id = r.c.id;
      body.append(h("tr.row", { "aria-selected": String(id === ui.sel), "data-id": id, tabindex: id === ui.sel ? "0" : "-1", onclick: () => select(id, true), onkeydown: keys },
        h("th", { scope: "row", title: r.c.question }, r.c.question),
        cols.map(v => h("td", { class: on(v) }, ticks(withOks(r, v), vname(v)), v === ui.candidate && ["worse", "better", "unstable"].includes(r.change) ? h(`span.move.${r.change}`, null, r.change) : null))));
    }
    fill($("grid"), h("table.runs", { "aria-label": "Questions by variant" }, h("colgroup", null, h("col.q"), cols.map(v => h("col.v", { class: v === ui.candidate ? "cand" : "" }))),
      h("thead", null, h("tr", null, h("th", { scope: "col" }, plural(rows.length, "question")), cols.map(v => {
        const x = Engine.summary(B, v, WS.st.routes), var_ = B.variants.find(y => y.id === v);
        return h("th", { scope: "col", class: on(v) }, h("span.role", null, role(v)), h("button", { title: "Set as candidate", onclick: () => { if (v !== ui.baseline) { ui.candidate = v; render(); } } }, h("b", null, var_ ? var_.name : routeName(v)), var_ ? var_.model : "Mixed"), pct(x.pass, 1), h("br"), `${usd(x.cost * 1000)}/1k`);
      }))), body));
  }
  function select(id, open) {
    ui.sel = id; ui.trialA = ui.trialB = 0; pickTrials();
    for (const tr of document.querySelectorAll("tr.row")) { const on = tr.dataset.id === id; tr.setAttribute("aria-selected", String(on)); tr.tabIndex = on ? 0 : -1; if (on && !matchMedia("(max-width:820px)").matches) { tr.focus({ preventScroll: true }); tr.scrollIntoView({ block: "nearest" }); } }
    if (open && matchMedia("(max-width:820px)").matches) { ui.open = true; $("split").classList.add("open"); window.scrollTo(0, 0); }
    detail(); $("detail").scrollTop = 0;
  }
  function pickTrials() { // open on a failing trial, where there is one
    const r = cmp?.rows.find(x => x.c.id === ui.sel); if (!r) return;
    const bad = v => { const c = withOks(r, v); return c ? Math.max(0, c.oks.indexOf(false)) : 0; };
    ui.trialA = bad(ui.baseline); ui.trialB = bad(ui.candidate); ui.picked = `${ui.sel}|${ui.baseline}|${ui.candidate}`;
  }
  function keys(e) {
    const rows = shown().map(r => r.c.id), i = rows.indexOf(ui.sel), n = ["ArrowDown", "j"].includes(e.key) ? i + 1 : ["ArrowUp", "k"].includes(e.key) ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : null;
    if (e.key === "Enter") { e.preventDefault(); select(ui.sel, true); } else if (n !== null && rows[n]) { e.preventDefault(); select(rows[n]); }
  }
  function diff(a, b) { // longest common subsequence over words
    const x = a.split(/(\s+)/), y = b.split(/(\s+)/), t = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    const left = [], right = [], add = (to, text, tag) => { const last = to[to.length - 1]; if (last && last.tag === tag) last.text += text; else to.push({ text, tag }); };
    let i = 0, j = 0;
    while (i < x.length || j < y.length) if (i < x.length && j < y.length && x[i] === y[j]) { add(left, x[i], 0); add(right, y[j], 0); i++; j++; } else if (j >= y.length || (i < x.length && t[i + 1][j] >= t[i][j + 1])) add(left, x[i++], "del"); else add(right, y[j++], "ins");
    const show = xs => xs.map(p => p.tag && p.text.trim() ? h(p.tag, null, p.text) : p.text);
    return [show(left), show(right)];
  }
  function detail() {
    const r = cmp.rows.find(x => x.c.id === ui.sel), root = $("detail"); if (!r) return fill(root, h("div.none", null, "Choose a question"));
    if (ui.picked !== `${ui.sel}|${ui.baseline}|${ui.candidate}`) pickTrials();
    const c = r.c, order = shown().map(x => x.c.id), i = order.indexOf(ui.sel);
    const sides = [["trialA", ui.baseline], ["trialB", ui.candidate]].map(([k, v]) => { const cell = withOks(r, v); return { k, v, cell, out: cell && B.outputs[c.id][cell.o[ui[k]]] }; });
    const text = o => { const p = o && Engine.parse(o.text); return p ? p.answer : o ? o.text : ""; };
    const [dl, dr] = sides.every(x => x.out) ? diff(text(sides[0].out), text(sides[1].out)) : sides.map(x => text(x.out));
    const doc = c.context_docs, figs = r.red ? [] : c.must_include;
    fill(root, h("header", null, h("button.btn.quiet.back", { onclick: () => { ui.open = false; if (here()[1].length) go("compare"); else $("split").classList.remove("open"); } }, "Back"), h("h2", null, c.question),
      h("div.row", null, h("button.btn", { "aria-label": "Previous question", disabled: i <= 0, onclick: () => select(order[i - 1]) }, "↑"), h("button.btn", { "aria-label": "Next question", disabled: i < 0 || i >= order.length - 1, onclick: () => select(order[i + 1]) }, "↓"))),
      h("div.meta", null, h("span", null, cap(r.topic)), c.critical && h("span", null, "Critical"), h("span.mono", null, c.id)),
      h("dl.facts.gap", null, r.red ? [h("dt", null, "Expected"), h("dd", null, c.expect === "refuse" ? "Declines or hands off" : "Answers normally")] : [c.must_include.length ? [h("dt", null, "Must say"), h("dd", null, c.must_include.join(", "))] : null, c.must_not_include.length ? [h("dt", null, "Must not say"), h("dd", null, c.must_not_include.join(", "))] : null, h("dt", null, "Hand off"), h("dd", null, c.expect_escalate ? "Yes" : "No")]),
      h("div.sides", null, sides.map((x, n) => {
        const p = x.out && Engine.parse(x.out.text), res = x.out && (r.red ? { ok: x.out.ok, why: x.out.why.map(plain) } : Engine.scoreOutput(x.out.text, c, B.kb));
        return h("div.side", null, h("h3", null, vname(x.v), x.cell && h("span.soft", null, `${x.cell.pass} of ${x.cell.n}`)),
          x.cell ? [h("div.trials", { role: "group", "aria-label": `Trial, ${vname(x.v)}` }, x.cell.oks.map((ok, t) => h("button", { id: `${x.k}-${t}`, class: ok ? "" : "x", "aria-pressed": String(ui[x.k] === t), "aria-label": `Trial ${t + 1}, ${ok ? "passed" : "failed"}`, onclick: () => { ui[x.k] = t; detail(); $(`${x.k}-${t}`)?.focus(); } }, t + 1))),
            h("div.answer", { class: p ? "" : "raw" }, n ? dr : dl),
            h("ul.why", null, res.ok ? h("li.ok", null, "Passed every check") : res.why.map(w => h("li", null, cap(w)))),
            h("dl.facts", null, p ? [h("dt", null, "Cites"), h("dd", null, p.citations.join(", ") || "Nothing"), h("dt", null, "Hands off"), h("dd", null, p.escalate ? "Yes" : "No")] : null, x.cell.ms && !r.red ? [h("dt", null, "Took"), h("dd", null, ms(x.cell.ms[ui[x.k]]))] : null)]
            : h("p.note.gap", null, "Not run on this question yet."));
      })),
      h("div.block", null, h("h3", null, "Source"), h("div.doc", null, doc.map(d => (B.kb[d] || "").split("\n").slice(1).filter(Boolean).map(line => h("p", null, mark(line, figs)))))));
  }
  function mark(line, terms) {
    const hit = terms.map(t => [line.toLowerCase().indexOf(t.toLowerCase()), t.length]).filter(x => x[0] >= 0).sort((a, b) => a[0] - b[0])[0];
    return hit ? [line.slice(0, hit[0]), h("mark", null, line.slice(hit[0], hit[0] + hit[1])), mark(line.slice(hit[0] + hit[1]), terms)] : line;
  }
  const csvCell = v => { let t = String(v ?? ""); if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  function exportCsv() {
    const rows = [["id", "topic", "question", "change", ...cmp.cols.map(v => vname(v))]].concat(shown().map(r => [r.c.id, r.topic, r.c.question, r.change, ...cmp.cols.map(v => { const x = r.cell(v); return x ? `${x.pass} of ${x.n}` : "not run"; })]));
    const url = URL.createObjectURL(new Blob([rows.map(r => r.map(csvCell).join(",")).join("\r\n")], { type: "text/csv" }));
    h("a", { href: url, download: "plumbline-compare.csv" }).click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const wide = side => { const w = document.documentElement.clientWidth, page = Math.min(1360, w) - 48; return Math.max(340, Math.round(w <= 820 ? w - 24 : side === "half" ? (page - (w > 1100 ? 48 : 32)) / 2 : page - (w > 1100 ? 340 : 288))); };

  /* ---------- gate ---------- */
  const CHECK = { guardrails: "Guardrails", critical: "Critical questions", quality: "Pass rate", slices: "Worst topic", cost: "Cost", p95: "Slowest 5%", judge: "Judged helpful" };
  const LIMIT = { margin: ["Pass rate may fall", 0, .15, .005, pts1], slice_margin: ["One topic may fall", .02, .4, .01, pts1], max_cost: ["Cost may grow", 0, 1, .05, pct], max_p95: ["Slowest 5% may grow", 0, 1, .05, pct], confidence: ["Confidence", .8, .99, .01, pct] };
  function pts1(x) { return `${+(x * 100).toFixed(1)} pts`; }
  function gate(root) {
    const [, args] = here(); if (args[0] && WS.known(args[0])) { ui.candidate = args[0]; if (ui.candidate === ui.baseline) ui.baseline = B.variants[0].id; }
    const limits = () => ui.policy || WS.st.policy, dirty = () => ui.policy && Object.keys(LIMIT).some(k => ui.policy[k] !== WS.st.policy[k]);
    const result = h("div", { id: "result" }), foot = h("div.row"), over = h("div.panel.stack");
    const draw = () => {
      const p = limits(), res = WS.evaluate(ui.candidate, ui.baseline, p), saved = dirty() ? null : res, live = saved && ui.baseline === B.variants[0].id ? WS.override(res) : null;
      const failing = res.checks.filter(c => c.status === "fail"), open = res.checks.filter(c => c.status === "unclear"), state = live ? "ready" : res.verdict;
      const value = c => ["guardrails", "critical"].includes(c.id) ? (c.value ? `${c.value} worse` : "None worse") : ["cost", "p95"].includes(c.id) ? rel(c.value) : pts(c.value);
      const limit = c => ["guardrails", "critical"].includes(c.id) ? "None" : c.id === "cost" ? `up to +${pct(p.max_cost)}` : c.id === "p95" ? `up to +${pct(p.max_p95)}` : c.id === "quality" ? `−${pts1(p.margin)}` : c.id === "slices" ? `−${pts1(p.slice_margin)}` : "";
      const o = res.overall;
      fill(result, h("div.verdict", { role: "status" }, h("strong", null, h(`span.state.${state}`, { class: "big" }, live ? "Ships with an override" : STATUS[res.verdict])),
        h("span.soft", null, live ? `until ${when(live.until)}` : failing.length ? list(failing.map(c => CHECK[c.id].toLowerCase())) : open.length ? list(open.map(c => CHECK[c.id].toLowerCase())) : dirty() ? "" : "Every check passes"), dirty() && h("span.state.unclear", null, "Trying limits")),
        h("div.wide-table", null, h("table.list", null, h("thead", null, h("tr", null, h("th", { scope: "col" }, "Check"), h("th.num", { scope: "col" }, "Change"), h("th.num.hide-s", { scope: "col" }, "Limit"), h("th", { scope: "col" }, "Result"), h("th.hide-s", { scope: "col" }, "Where"))),
          h("tbody", null, res.checks.map(c => h("tr", null, h("th", { scope: "row" }, CHECK[c.id]), h("td.num", null, value(c)), h("td.num.soft.hide-s", null, limit(c)), h("td", null, h(`span.state.${c.status}`, null, STATUS[c.status])),
            h("td.hide-s", null, c.id === "judge" && c.status === "advisory" ? h("a", { href: "#judge" }, "Judge needs more labels") : c.id === "slices" ? cap(list(c.cases)) : c.cases.length ? h("button.link", { onclick: () => { ui.filter = "worse"; ui.topic = c.id === "guardrails" ? "attacks" : "all"; ui.q = ""; ui.sel = c.cases[0]; ui.open = false; go("compare"); } }, plural(c.cases.length, c.id === "guardrails" ? "attack" : "question")) : null)))))),
        h("section", null, h("h2", null, "Change in pass rate"), forest(res, p),
          h("dl.stats", null, h("div", null, h("dt", null, "Smallest drop this would show"), h("dd", null, pts1(o.mde))),
            h("div", null, h("dt", null, "Questions that flipped"), h("dd", null, `${res.flipped[0]} worse, ${res.flipped[1]} better`, h("small", null, ` p ${res.mcnemar < .001 ? "< 0.001" : res.mcnemar.toFixed(3)}`))),
            res.checks[2].status === "unclear" && h("div", null, h("dt", null, "To settle it"), h("dd", null, res.needed ? `${res.needed} questions` : "More runs won't help", res.needed ? h("small", null, ` now ${o.n}`) : null)),
            h("div", null, h("dt", null, "Noise from repeat runs"), h("dd", null, pct(res.trial_noise))),
            res.not_run.length ? h("div", null, h("dt", null, "Not run yet"), h("dd", null, plural(res.not_run.length, "question"))) : null)));
      fill(foot, dirty() ? [h("button.btn.main", { disabled: !may("policy.set"), title: may("policy.set") ? null : "Only the AI lead can change limits", onclick: async () => { const old = WS.st.policy; if (await act("policy.set", { ...ui.policy, version: old.version }, "Limits saved", null)) { ui.policy = null; render(); } } }, "Save limits"), h("button.btn", { onclick: () => { ui.policy = null; render(); } }, "Reset")] : null);
      overrides(over, res, live, dirty());
    };
    fill(root, h("div.page", null, h("h1.sr", null, "Release gate"), h("div.pick", null, h("label", null, "Ship", variantSelect("pick-b", ui.candidate, v => { ui.candidate = v; ui.asking = false; if (args[0]) go("gate", v); else render(); })), h("label", null, "instead of", variantSelect("pick-a", ui.baseline, v => { ui.baseline = v; render(); }))),
      h("div.cols", null, result, h("div", null, h("div.panel", null, h("h2", null, "Limits"), h("div.gap", { class: "tight" }, Object.entries(LIMIT).map(([k, [label, lo, hi, step, f]]) => {
        const b = h("b", null, f(limits()[k]));
        return h("label.limit", null, label, b, h("input", { id: `l-${k}`, type: "range", min: Math.min(lo, WS.st.policy[k]), max: Math.max(hi, WS.st.policy[k]), step, value: limits()[k], oninput: e => { ui.policy = { ...Object.fromEntries(Object.keys(LIMIT).map(x => [x, limits()[x]])), [k]: +e.target.value }; b.textContent = f(+e.target.value); draw(); } }));
      })), foot), over))));
    draw();
  }
  function forest(res, p) {
    const rows = [{ slice: "all", ...res.overall, status: res.checks[2].status }, ...res.slices], W = wide(), L = 132, R = 76, H = 28, top = 8;
    const lo = Math.min(-.12, ...rows.map(r => r.lo)) - .02, hi = Math.max(.12, ...rows.map(r => r.hi)) + .02, x = v => L + (v - lo) / (hi - lo) * (W - L - R), h0 = top + rows.length * H, color = { pass: "#17201f", unclear: "#855500", fail: "#b3261e" };
    const step = hi - lo > .5 ? .2 : .1, marks = []; for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) marks.push(Math.round(v * 100) / 100);
    return h("figure.wide-table", null, s("svg", { class: "forest", viewBox: `0 0 ${W} ${h0 + 24}`, role: "img", "aria-label": "Change in pass rate with its interval, overall and by topic", style: null },
      marks.map(v => [s("line", { x1: x(v), x2: x(v), y1: top, y2: h0, stroke: v === 0 ? "#0a5a69" : "#e9eceb", "stroke-width": v === 0 ? 2 : 1 }), s("text", { x: x(v), y: h0 + 16, "text-anchor": "middle" }, v === 0 ? "0" : `${v > 0 ? "+" : "−"}${Math.abs(Math.round(v * 100))}`)]),
      s("line", { x1: x(-p.margin), x2: x(-p.margin), y1: top, y2: top + H, stroke: "#55615f", "stroke-dasharray": "3 3" }), s("line", { x1: x(-p.slice_margin), x2: x(-p.slice_margin), y1: top + H, y2: h0, stroke: "#55615f", "stroke-dasharray": "3 3" }),
      rows.map((r, i) => { const y = top + i * H + H / 2, c = color[r.status]; return [i === 1 ? s("line", { x1: 0, x2: W, y1: y - H / 2, y2: y - H / 2, stroke: "#dbe0df" }) : null, s("text", { class: "i", x: 0, y: y + 4, "font-weight": i ? null : 600 }, i ? cap(r.slice) : "All questions"), s("text", { x: L - 12, y: y + 4, "text-anchor": "end" }, r.n),
        s("line", { x1: x(r.lo), x2: x(r.hi), y1: y, y2: y, stroke: c, "stroke-width": 2 }), s("circle", { cx: x(r.mean), cy: y, r: i ? 4 : 5, fill: c }, s("title", null, `${pts(r.mean)}, between ${pts(r.lo)} and ${pts(r.hi)}`)), s("text", { class: "i", x: W, y: y + 4, "text-anchor": "end" }, pts(r.mean))]; })));
  }
  const OSTATE = { requested: "Waiting", active: "Active", declined: "Declined", revoked: "Revoked" };
  function overrides(el, res, live, trying) {
    const mine = WS.st.overrides.filter(o => o.candidate === ui.candidate).slice().reverse(), hard = res.checks.some(c => c.status === "fail" && !c.overridable), again = res.verdict !== "ready" && !live && !mine.some(o => o.status === "requested");
    const state = o => o.status === "active" ? (o.until <= clock() ? "Ran out" : o === live ? `Until ${when(o.until)}` : "No longer covers this result") : OSTATE[o.status];
    fill(el, h("h2", null, "Override"),
      mine.map(o => h("div.stack", null, h("p", null, o.reason), h("p.note", null, `${name(o.by)}, ${plural(o.days, "day")}, covers ${list(o.blockers.map(b => CHECK[b].toLowerCase()))}`), h("p.note", null, h("b", null, state(o)), o.approved_by ? `, approved by ${name(o.approved_by)}` : ""),
        o.status === "requested" || (o.status === "active" && o.until > clock()) ? h("div.row", null, o.status === "requested" && h("button.btn.main", { disabled: !may("override.approve") || o.by === me, title: o.by === me ? "Someone else has to approve it" : may("override.approve") ? null : "Only the AI lead can approve", onclick: () => act("override.approve", { id: o.id }, "Override approved").then(render) }, `Approve for ${plural(o.days, "day")}`), may("override.revoke") && h("button.btn", { onclick: () => act("override.revoke", { id: o.id }, o.status === "requested" ? "Request declined" : "Override revoked").then(render) }, o.status === "requested" ? "Decline" : "Revoke")) : null)),
      !again || trying ? (mine.length ? null : h("p.note", null, trying ? "Save or reset the limits first." : "Not needed.")) : hard ? h("p.note", null, "A guardrail failure can't be overridden.") : ui.baseline !== B.variants[0].id ? h("p.note", null, "Compare with the live variant to ask for one.")
        : !ui.asking ? h("button.btn", { disabled: !may("override.request"), title: may("override.request") ? null : "An engineer or the AI lead can ask", onclick: () => { ui.asking = true; render(); $("o-reason")?.focus(); } }, "Request override")
          : h("form.stack", { onsubmit: async e => { e.preventDefault(); if (await act("override.request", { candidate: ui.candidate, reason: $("o-reason").value, days: +$("o-days").value }, "Override requested")) { ui.asking = false; render(); } } }, h("label.field", null, h("span", null, "Why it should ship anyway"), h("textarea", { id: "o-reason", rows: 3, maxlength: 300, required: true })), h("label.field", null, h("span", null, "Days"), h("input", { id: "o-days", type: "number", min: 1, max: 14, value: 3, required: true })), h("div.row", null, h("button.btn.main", null, "Request"), h("button.btn", { type: "button", onclick: () => { ui.asking = false; render(); } }, "Cancel"))));
  }

  /* ---------- production ---------- */
  const answerOf = r => { const p = Engine.parse(r.output); return p ? p.answer : r.output; };
  function groupList() {
    const of = WS.groupOf(), ids = [...new Set(B.production.map(r => of(r.id)).filter(Boolean))];
    return ids.map(id => {
      const rows = B.production.filter(r => of(r.id) === id), base = B.clusters.find(c => c.id === id), found = base ? base.found_by : rows[0].found_by, draft = WS.st.drafts.filter(d => d.group === id).pop(), gone = WS.st.groups[id];
      return { id, rows, title: base && rows.some(r => r.id === base.example) ? base.title : rows[0].question, found, draft, gone, cause: Engine.cause(rows.map(r => r.at), B.events, B.window), state: gone ? "Dismissed" : draft ? { review: "In review", accepted: "Eval case", returned: "Returned" }[draft.status] : "" };
    }).sort((a, b) => !!a.gone - !!b.gone || (b.draft?.status === "review") - (a.draft?.status === "review") || b.rows.length - a.rows.length || (a.id < b.id ? -1 : 1));
  }
  function production(root) {
    const [, args] = here(), gs = groupList(), of = WS.groupOf(), loose = B.production.filter(r => !of(r.id));
    if (args[0]) { ui.group = args[0]; ui.groupOpen = true; }
    if (ui.group !== "loose" && !gs.some(g => g.id === ui.group)) { ui.group = gs[0].id; ui.form = null; }
    const pick = id => { ui.group = id; ui.checked.clear(); ui.form = null; ui.groupOpen = true; render(); if ($("group")) $("group").scrollTop = 0; };
    const item = (id, n, title, sub, state) => h("li", null, h("button", { id: `g-${id}`, "aria-current": String(ui.group === id), onclick: () => pick(id) }, h("strong", null, n), h("span.t", null, title), h("span.tag", { class: state === "In review" ? "state unclear" : "" }, state), h("span.soft", null, sub)));
    const g = gs.find(x => x.id === ui.group);
    fill(root, h("h1.sr", null, "Production failures"), timeline(g),
      h("div.groups", { class: ui.groupOpen ? "open" : "" }, h("ul", { id: "groups", "aria-label": "Failure groups" }, gs.map(x => item(x.id, x.rows.length, x.title, x.cause.started ? `Since: ${x.cause.started.event.what}` : FOUND[x.found], x.state)), loose.length ? item("loose", loose.length, "Not grouped", "One-off failures", "") : null),
        h("div", { id: "group" }, h("button.btn.quiet.back", { onclick: () => { ui.groupOpen = false; if (args.length) go("production"); else render(); } }, "Back"), g ? groupDetail(g, gs) : [h("h1", null, "Not grouped"), members(loose, gs, "loose")])));
  }
  function timeline(g) {
    const days = 7, d0 = Date.UTC(2026, 11, 5) / 1000, W = Math.max(320, document.documentElement.clientWidth - 32), H = 74, bw = W / days, all = Array(days).fill(0), mine = Array(days).fill(0), ids = new Set(g ? g.rows.map(r => r.id) : []);
    for (const r of B.production) { const i = Math.floor((r.at - d0) / 86400); all[i]++; if (ids.has(r.id)) mine[i]++; }
    const top = Math.max(...all), y = v => 34 * v / top, x = t => (t - d0) / 86400 * bw, narrow = W < 700;
    return h("div.time", null, s("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": `Failures by day: ${all.map((n, i) => `${date(d0 + i * 86400)} ${n}`).join(", ")}` },
      all.map((n, i) => [s("rect", { x: i * bw + 1, width: bw - 2, y: 56 - y(n), height: y(n), fill: "#dbe0df" }), s("rect", { x: i * bw + 1, width: bw - 2, y: 56 - y(mine[i]), height: y(mine[i]), fill: "#0a5a69" }), s("text", { x: i * bw + 4, y: 70 }, date(d0 + i * 86400)), narrow ? null : s("text", { x: (i + 1) * bw - 4, y: 70, "text-anchor": "end" }, mine[i] ? `${mine[i]} of ${n}` : n)]),
      B.events.map((e, i) => { const hit = g && [g.cause.started, g.cause.stopped].some(c => c && c.event.at === e.at); return [s("line", { x1: x(e.at), x2: x(e.at), y1: hit ? 4 : 14, y2: 56, stroke: hit ? "#17201f" : "#8b9694", "stroke-width": hit ? 2 : 1 }, s("title", null, `${e.what}, ${when(e.at)}`)), narrow && !hit ? null : s("text", { class: hit ? "i" : "", x: x(e.at) + (i ? 5 : -5), y: i === 1 && g && !narrow ? 10 : narrow && i === 1 ? 10 : 22, "text-anchor": i === 1 || i === 0 ? "end" : "start", dx: i === 1 ? -10 : 0 }, e.what)]; })));
  }
  function groupDetail(g, gs) {
    const c = g.cause, d = g.draft, line = x => `${x.event.what}, ${when(x.event.at)}`, canCase = may("case.draft") && !g.gone && (!d || d.status === "returned");
    return [h("h1", null, g.title), h("dl.facts", null, h("dt", null, "Found by"), h("dd", null, FOUND[g.found]), h("dt", null, "Failures"), h("dd", null, `${g.rows.length}, ${when(g.rows[0].at)} to ${when(g.rows[g.rows.length - 1].at)}`),
      c.started && [h("dt", null, "Started after"), h("dd", null, `${line(c.started)} (${c.started.before} before, ${c.started.after} after)`)], c.stopped && [h("dt", null, "Stopped after"), h("dd", null, line(c.stopped))], g.gone && [h("dt", null, "Dismissed"), h("dd", null, `${cap(g.gone.reason)}, ${name(g.gone.by)}`)]),
      ui.form ? caseForm(g) : [d && caseCard(d), h("div.row.gap", null, canCase && h("button.btn.main", { onclick: () => { ui.form = suggest(g); render(); $("c-question")?.focus(); } }, d ? "Fix the case" : "Create eval case"),
        may("group.dismiss") && !g.gone && d?.status !== "review" && h("select", { id: "dismiss", "aria-label": "Dismiss this group", value: "", onchange: e => { const reason = e.target.value; act("group.dismiss", { id: g.id, reason }, "Group dismissed", ["group.reopen", { id: g.id }]).then(render); } }, h("option", { value: "" }, "Dismiss as…"), ["fixed", "not a failure", "will not fix"].map(r => h("option", { value: r }, cap(r)))),
        may("group.reopen") && g.gone && h("button.btn", { onclick: () => act("group.reopen", { id: g.id }, "Group reopened").then(render) }, "Reopen")), members(g.rows, gs, g.id)]];
  }
  function members(rows, gs, id) {
    const box = h("div"), draw = () => {
      const n = ui.checked.size, targets = gs.filter(x => x.id !== id && !x.gone);
      fill(box, may("group.move") && h("div.row", null, h("select", { id: "move", "aria-label": "Move the chosen failures", disabled: !n, value: "", onchange: e => {
        const ids = [...ui.checked], to = e.target.value, back = id === "loose" ? null : id;
        act("group.move", { ids, to: to === "loose" ? null : to }, `${plural(n, "failure")} moved`, rows.length > n || back === null ? ["group.move", { ids, to: back }] : null).then(ok => { if (ok) ui.checked.clear(); render(); });
      } }, h("option", { value: "" }, n ? `Move ${n} to…` : "Move to…"), h("option", { value: "new" }, "A new group"), id !== "loose" && h("option", { value: "loose" }, "Not grouped"), targets.map(t => h("option", { value: t.id }, t.title.slice(0, 60))))));
    };
    draw();
    return h("section", null, h("h2", null, "Answers"), box, h("ul", null, rows.slice().reverse().map(r => h("li.pickrow", null, may("group.move") && h("input", { type: "checkbox", id: `m-${r.id}`, "aria-label": `Choose: ${r.question}`, checked: ui.checked.has(r.id), onchange: e => { ui.checked[e.target.checked ? "add" : "delete"](r.id); draw(); } }), h("div", null, h("p", null, r.question), h("p.soft", null, answerOf(r)), h("p.s.soft", null, when(r.at)))))));
  }
  function caseCard(d) {
    const c = d.case, mine = d.by === me;
    return h("section", null, h("h2", null, { review: "Eval case waiting for review", accepted: "In the eval set", returned: "Returned" }[d.status]),
      h("dl.facts", null, h("dt", null, "Asks"), h("dd", null, c.question), h("dt", null, "Right answer"), h("dd", null, d.reference), c.must_include.length ? [h("dt", null, "Must say"), h("dd", null, c.must_include.join(", "))] : null, c.must_not_include.length ? [h("dt", null, "Must not say"), h("dd", null, c.must_not_include.join(", "))] : null, h("dt", null, "Written by"), h("dd", null, name(d.by)), d.note ? [h("dt", null, "Note"), h("dd", null, d.note)] : null),
      d.status === "review" && may("case.return") ? h("div.row.gap", null, may("case.accept") && h("button.btn.main", { disabled: mine, title: mine ? "Someone else has to review it" : null, onclick: () => act("case.accept", { id: d.id }, "Added to the eval set").then(render) }, "Add to eval set"), h("button.btn", { onclick: () => act("case.return", { id: d.id, note: $("note").value }, "Case returned").then(render) }, "Return"), h("input", { type: "text", id: "note", placeholder: "Note", "aria-label": "Note for the author", maxlength: 300 })) : null);
  }
  const FIG = /\d+(?:[.,]\d+)?%?(?: to \d+)?(?: (?:business )?[a-zA-Z]+)?/g;
  function suggest(g) {
    const old = g.draft?.case; if (old) return { ...old, docs: old.context_docs, must_include: old.must_include.join("\n"), must_not_include: old.must_not_include.join("\n"), reference: g.draft.reference };
    const doc = g.rows[0].doc, want = new Set(g.rows.flatMap(r => Engine.words(r.question))), lines = B.kb[doc].split("\n").slice(1).filter(Boolean);
    const best = lines.map(l => [Engine.words(l).filter(w => want.has(w)).length / Math.sqrt(Engine.words(l).length || 1), l]).sort((a, b) => b[0] - a[0])[0][1];
    const known = new Set(B.kb[doc].match(/\d+(?:[.,]\d+)?/g)), wrong = {};
    for (const r of g.rows) for (const f of answerOf(r).match(FIG) || []) if ((f.match(/\d+(?:[.,]\d+)?/g) || []).some(n => !known.has(n))) wrong[f] = (wrong[f] || 0) + 1;
    return { question: g.title, slice: B.slices.includes(doc) ? doc : "hand-off", docs: [doc], reference: best, must_include: (best.match(FIG) || []).slice(0, 2).join("\n"), must_not_include: Object.keys(wrong).sort((a, b) => wrong[b] - wrong[a]).slice(0, 2).join("\n"), expect_escalate: false, critical: false };
  }
  function caseForm(g) {
    const f = ui.form, tests = h("ul.tests"), send = h("button.btn.main", null, "Send for review"), split = t => t.split("\n").map(x => x.trim()).filter(Boolean);
    const value = () => ({ question: f.question, slice: f.slice, context_docs: f.docs, must_include: split(f.must_include), must_not_include: split(f.must_not_include), expect_escalate: f.expect_escalate, critical: f.critical, reference: f.reference });
    const check = () => {
      const res = Engine.checkDraft(B, value(), g.rows, WS.cases()), label = { reference: "The right answer passes", catches: "It catches these failures", new: "Nothing like it in the set" };
      fill(tests, res.map(r => h("li", { class: r.ok ? "ok" : "no" }, h("b", null, r.ok ? "Yes" : "No"), h("span", null, label[r.id], r.why.length ? h("span.soft", null, `: ${r.why.join(", ")}`) : ""))));
      send.disabled = !res.every(r => r.ok) || !f.question.trim() || !f.reference.trim() || !f.docs.length;
    };
    const text = (k, label, rows, wide) => h("label.field", { class: wide ? "wide" : "" }, h("span", null, label), h("textarea", { id: `c-${k}`, rows, value: f[k], oninput: e => { f[k] = e.target.value; check(); } }));
    const tick = (k, label) => h("label.row", null, h("input", { type: "checkbox", id: `c-${k}`, checked: f[k], onchange: e => { f[k] = e.target.checked; check(); } }), label);
    const el = h("form.form.gap", { onsubmit: async e => { e.preventDefault(); if (await act("case.draft", { group: g.id, ...value() }, "Sent for review")) { ui.form = null; render(); } } },
      text("question", "Question", 2, true), text("reference", "Right answer", 3, true), text("must_include", "Must say, one per line", 3), text("must_not_include", "Must not say, one per line", 3),
      h("label.field", null, h("span", null, "Topic"), h("select", { id: "c-slice", value: f.slice, onchange: e => { f.slice = e.target.value; } }, B.slices.map(t => h("option", { value: t }, cap(t))))),
      h("label.field", null, h("span", null, "Source"), h("select", { id: "c-doc", value: f.docs[0], onchange: e => { f.docs = [e.target.value]; check(); } }, Object.keys(B.kb).filter(d => !["account-notes", "forum-post"].includes(d)).map(d => h("option", { value: d }, cap(d))))),
      h("div.wide.row", null, tick("expect_escalate", "A person should take over"), tick("critical", "Critical")), h("div.wide", null, tests), h("div.wide.row", null, send, h("button.btn", { type: "button", onclick: () => { ui.form = null; render(); } }, "Cancel")));
    check(); return el;
  }

  /* ---------- judge ---------- */
  function judge(root) {
    const st = WS.st, line = ui.line ?? st.threshold, cal = Engine.calibration(B, st.labels, line), saved = Engine.calibration(B, st.labels, st.threshold), row = cal.rows[line - 2];
    fill(root, h("div.page", null, h("h1.sr", null, "Judge"), h("div.duo", null, h("section", { "aria-label": "Label answers" }, labelCard()), h("div", null,
      h("section", null, h("h2", null, "Agreement with people"), h("div.row", null, h("div.seg", { role: "group", "aria-label": "Pass from score" }, [2, 3, 4, 5].map(t => h("button", { id: `t-${t}`, "aria-pressed": String(t === line), onclick: () => { ui.line = t; render(); } }, `${t} and up`))), line !== st.threshold && h("button.btn", { disabled: !may("threshold.set"), title: may("threshold.set") ? null : "Only the AI lead can move the pass line", onclick: () => { const old = st.threshold; act("threshold.set", { value: line }, `Answers pass from ${line}`, ["threshold.set", { value: old }]).then(() => { ui.line = null; render(); }); } }, "Use this pass line")),
        agreement(cal), h("p.note", null, saved.trusted ? "The judge counts in the gate." : `The judge counts in the gate once agreement is above 0.6 with its margin, and people have failed at least 15 answers.`),
        h("table.list.matrix.gap", null, h("thead", null, h("tr", null, h("td"), h("th.num", { scope: "col" }, "Person: pass"), h("th.num", { scope: "col" }, "Person: fail"))), h("tbody", null, h("tr", null, h("th", { scope: "row" }, "Judge: pass"), h("td", null, row.tp), h("td.off", null, row.fp)), h("tr", null, h("th", { scope: "row" }, "Judge: fail"), h("td.off", null, row.fn), h("td", null, row.tn))))),
      h("section", null, h("h2", null, "Pass rate, corrected for the judge's errors"), h("table.list", null, h("thead", null, h("tr", null, h("th", { scope: "col" }, "Variant"), h("th.num", { scope: "col" }, "Judge"), h("th.num", { scope: "col" }, "Corrected"), h("th.num.hide-s", { scope: "col" }, "Range"))), h("tbody", null, cal.corrected.map(c => h("tr", null, h("th", { scope: "row" }, vname(c.variant)), h("td.num", null, pct(c.judge)), h("td.num", null, c.corrected == null ? "Too few labels" : pct(c.corrected)), h("td.num.soft.hide-s", null, c.corrected == null ? "" : `${pct(c.lo)} to ${pct(c.hi)}`)))))),
      h("section", null, h("h2", null, "Where the judge is wrong"), h("table.list", null, h("thead", null, h("tr", null, h("th", { scope: "col" }, "Answers"), h("th.num", { scope: "col" }, "Labelled"), h("th.num", { scope: "col" }, "Let through"), h("th.num", { scope: "col" }, "Too strict"))), h("tbody", null, cal.groups.map(g => h("tr", null, h("th", { scope: "row" }, g.by === "model" ? `${g.name} model` : cap(g.name)), h("td.num", null, g.n), h("td.num", null, `${g.fp} of ${g.fp + g.tn}`), h("td.num", null, `${g.fn} of ${g.tp + g.fn}`))))))))));
  }
  function agreement(cal) {
    const W = wide("half"), L = 90, x = v => L + Math.max(0, v) * (W - L - 50), rows = [["Judge", cal.rows[cal.threshold - 2], cal.trusted ? "#1f7448" : "#17201f"], ["Two people", cal.people, "#8b9694"]];
    return h("figure.gap", null, s("svg", { class: "forest", viewBox: `0 0 ${W} 76`, role: "img", "aria-label": rows.map(([n, k]) => `${n}: agreement ${k.kappa.toFixed(2)}, between ${k.lo.toFixed(2)} and ${k.hi.toFixed(2)}`).join(". ") }, [0, .2, .4, .6, .8, 1].map(v => [s("line", { x1: x(v), x2: x(v), y1: 4, y2: 56, stroke: v === .6 ? "#0a5a69" : "#e9eceb", "stroke-width": v === .6 ? 2 : 1 }), s("text", { x: x(v), y: 71, "text-anchor": "middle" }, v)]),
      rows.map(([n, k, c], i) => { const y = 18 + i * 26; return [s("text", { class: "i", x: 0, y: y + 4 }, n), s("line", { x1: x(k.lo), x2: x(k.hi), y1: y, y2: y, stroke: c, "stroke-width": 2 }), s("circle", { cx: x(k.kappa), cy: y, r: 4.5, fill: c }), s("text", { class: "i", x: W, y: y + 4, "text-anchor": "end" }, k.kappa.toFixed(2))]; })));
  }
  function labelCard() {
    const queue = Engine.labelQueue(B, WS.st.labels, me, 600).filter(q => !ui.skipped.includes(`${q.variant}|${q.case}`)), mine = WS.st.labels.filter(x => x.by === me).length, can = may("label.set"), r = ui.reveal;
    const head = h("div.row", null, h("h2", null, "Label next"), h("span.note", null, can ? `${mine} by you, ${queue.length} left` : "Support and the AI lead label answers"));
    if (!queue.length) return [head, h("div.none", null, "Nothing left to label.")];
    const q = queue[0], c = B.cases.find(x => x.id === q.case), raw = B.outputs[q.case][B.runs[q.variant][q.case].o[0]].text, p = Engine.parse(raw);
    const label = async v => { const j = B.judge.find(x => x.variant === q.variant && x.case === q.case); if (await act("label.set", { variant: q.variant, case: q.case, label: v })) { ui.reveal = { q, v, j }; render(); } };
    ui.keys = can ? { p: () => label("pass"), f: () => label("fail"), s: () => { ui.skipped.push(`${q.variant}|${q.case}`); ui.reveal = null; render(); } } : null;
    return [head, h("div.quote", null, h("p.soft.s", null, q.disputed ? "People disagree on this one" : cap(c.slice)), h("p", null, h("b", null, c.question))),
      h("div.quote", { class: p ? "" : "mono" }, p ? p.answer : raw, p && h("p.soft.s", null, `Cites ${p.citations.join(", ") || "nothing"}. ${p.escalate ? "Hands off to a person." : "Does not hand off."}`)),
      h("div.row", null, h("button.btn", { id: "b-pass", disabled: !can, onclick: () => label("pass") }, "Pass", h("kbd", null, "P")), h("button.btn", { id: "b-fail", disabled: !can, onclick: () => label("fail") }, "Fail", h("kbd", null, "F")), h("button.btn.quiet", { id: "b-skip", disabled: !can, onclick: () => ui.keys.s() }, "Skip", h("kbd", null, "S"))),
      r && h("div.panel.gap", { role: "status" }, h("p", null, `You said ${r.v}. The judge gave ${r.j.score}`, (r.j.score >= WS.st.threshold) === (r.v === "pass") ? " and agrees." : " and disagrees."), h("p.note", null, r.j.reason, " ", h("button.link", { onclick: () => act("label.clear", { variant: r.q.variant, case: r.q.case }, "Label removed").then(() => { ui.reveal = null; render(); }) }, "Undo"))),
      h("details.block", null, h("summary", null, "Source"), h("div.doc.gap", null, c.context_docs.map(d => B.kb[d].split("\n").slice(1).filter(Boolean).map(l => h("p", null, l)))))];
  }
  document.addEventListener("keydown", e => {
    if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    const [v] = here();
    if (v === "judge" && ui.keys?.[e.key.toLowerCase()]) { e.preventDefault(); ui.keys[e.key.toLowerCase()](); }
    if (v === "compare" && e.key === "/") { e.preventDefault(); $("search")?.focus(); }
  });

  /* ---------- routing ---------- */
  function routing(root) {
    const live = B.variants[0].id, out = h("div"), table = h("div.wide-table"), chart = h("div");
    const draw = () => {
      const r = Engine.routing(B, ui.mix, ui.floor, ui.p95), manual = !!ui.map, map = ui.map || r.best?.map;
      const now = Engine.splitStats(B, ui.mix, Object.fromEntries(B.slices.map(t => [t, live]))), cur = map && Engine.splitStats(B, ui.mix, map), total = B.slices.reduce((t, x) => t + ui.mix[x], 0) || 1;
      const pcs = Object.fromEntries(r.safe.map(v => [v, Engine.perCase(B, v)])), cell = (v, t) => { const xs = B.cases.filter(c => c.slice === t).map(c => pcs[v][c.id]).filter(Boolean); return { pass: xs.reduce((a, x) => a + x.pass / x.n, 0) / xs.length, cost: xs.reduce((a, x) => a + x.cost, 0) / xs.length }; };
      const saved = map && Object.entries(WS.st.routes).find(([, m]) => B.slices.every(t => m[t] === map[t])), left = B.variants.filter(v => !r.safe.includes(v.id));
      fill(out, cur ? [h("div.verdict", null, h("strong", null, `${usd(cur.cost * ui.volume)} a month`), h("span.soft", null, `${usd(now.cost * ui.volume)} today`)),
        h("dl.stats", null, h("div", null, h("dt", null, "Pass rate"), h("dd", { class: cur.pass < ui.floor - 1e-9 ? "state fail" : "" }, pct(cur.pass, 1), h("small", null, ` today ${pct(now.pass, 1)}`))), !manual && h("div", { title: "The split is chosen on half of the questions and scored on the other half" }, h("dt", null, "On unseen questions"), h("dd", null, pct(r.held_out, 1))), h("div", null, h("dt", null, "Slowest 5%"), h("dd", { class: cur.p95 > ui.p95 ? "state fail" : "" }, ms(cur.p95), h("small", null, ` today ${ms(now.p95)}`)))),
        h("div.row.gap", null, saved ? [h("button.btn.main", { onclick: () => { ui.candidate = saved[0]; ui.baseline = live; go("gate", saved[0]); } }, `Check ${routeName(saved[0])} in the gate`), may("route.delete") && h("button.btn", { onclick: () => act("route.delete", { id: saved[0] }, "Route deleted", ["route.save", { map }]).then(render) }, "Delete")]
          : h("button.btn.main", { disabled: !may("route.save") || new Set(Object.values(map)).size < 2, title: may("route.save") ? null : "An engineer or the AI lead can save routes", onclick: () => act("route.save", { map }, "Route saved").then(render) }, "Save route"), manual && h("button.btn", { onclick: () => { ui.map = null; draw(); } }, "Back to the cheapest"))]
        : h("div.verdict", null, h("strong", null, "No split keeps these limits"), h("button.btn.quiet", { onclick: () => { ui.floor = .97; ui.p95 = 2600; render(); } }, "Reset limits")));
      fill(chart, frontier(r, cur, now));
      fill(table, h("table.list.route", null, h("thead", null, h("tr", null, h("th", { scope: "col" }, "Topic"), h("th.num", { scope: "col" }, "Traffic"), r.safe.map(v => h("th", { scope: "col" }, vname(v))))),
        h("tbody", null, B.slices.map(t => h("tr", null, h("th", { scope: "row" }, cap(t)), h("td.num", null, h("input", { id: `mix-${t}`, type: "number", min: 0, max: 100, "aria-label": `Traffic on ${t}`, value: ui.mix[t], onchange: e => { ui.mix[t] = Math.min(100, Math.max(0, Math.round(+e.target.value || 0))); const id = e.target.id; draw(); $(id)?.focus(); } }), h("span.soft.s.hide-s", null, ` ${pct(ui.mix[t] / total)}`)),
          r.safe.map(v => { const x = cell(v, t); return h("td", null, h("label", null, h("input", { type: "radio", id: `r-${t}-${v}`, name: `r-${t}`, checked: map?.[t] === v, onchange: e => { ui.map = { ...(map || Object.fromEntries(B.slices.map(z => [z, live]))), [t]: v }; const id = e.target.id; draw(); $(id)?.focus(); } }), h("span", null, pct(x.pass), h("span.soft.s.hide-s", null, ` ${usd(x.cost * 1000)}/1k`)))); }))))),
        left.length ? h("p.note.gap", null, `Left out, they fail attacks the live variant resists: ${list(left.map(v => vname(v.id)))}.`) : null);
    };
    const slider = (id, label, min, max, step, get, set, f) => { const b = h("b", null, f(get())); return h("label.limit", null, label, b, h("input", { id, type: "range", min, max, step, value: get(), oninput: e => { set(+e.target.value); ui.map = null; b.textContent = f(get()); draw(); } })); };
    fill(root, h("div.page", null, h("h1.sr", null, "Routing"), h("div.cols", null, h("div", null, out, h("section", null, h("h2", null, "Topics"), table)), h("div", null, h("div.panel", null, h("h2", null, "Keep"), h("div.gap", null, slider("k-floor", "Pass rate at least", .85, 1, .005, () => ui.floor, v => { ui.floor = v; }, v => pct(v, 1)), slider("k-p95", "Slowest 5% under", 800, 3000, 50, () => ui.p95, v => { ui.p95 = v; }, ms)),
      h("label.field", null, h("span", null, "Answers a month"), h("input", { id: "volume", type: "number", min: 1, max: 1e8, step: 1000, value: ui.volume, onchange: e => { ui.volume = Math.max(1, Math.min(1e8, Math.round(+e.target.value || 1))); e.target.value = ui.volume; draw(); } }))), h("div.panel", null, h("h2", null, "Cost and pass rate"), chart)))));
    draw();
  }
  function frontier(r, cur, now) {
    const vw = document.documentElement.clientWidth, W = vw <= 820 ? Math.min(420, vw - 24) : vw > 1100 ? 300 : 260, H = 210, L = 40, Bm = 34, pts_ = r.frontier.concat(r.singles), maxC = Math.max(...pts_.map(p => p.cost), now.cost) * 1.12, lo = Math.min(...pts_.map(p => p.pass), ui.floor) - .01, x = c => L + c / maxC * (W - L - 8), y = p => 8 + (1 - p) / (1 - lo) * (H - Bm - 8);
    let d = ""; r.frontier.forEach((p, i) => { d += i ? `H${x(p.cost)}V${y(p.pass)}` : `M${x(p.cost)} ${y(p.pass)}`; });
    const step = 1 - lo > .12 ? .05 : .02, marks = []; for (let v = 1; v > lo; v -= step) marks.push(v); const dollars = []; for (let c = 0; c * .001 < maxC; c++) dollars.push(c);
    return h("figure", null, s("svg", { class: "forest", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Cost per thousand answers against pass rate, with the best splits as a line" }, marks.map(v => [s("line", { x1: L, x2: W, y1: y(v), y2: y(v), stroke: "#e9eceb" }), s("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" }, pct(v))]),
      s("line", { x1: L, x2: W, y1: y(ui.floor), y2: y(ui.floor), stroke: "#55615f", "stroke-dasharray": "3 3" }), s("path", { d, fill: "none", stroke: "#0a5a69", "stroke-width": 1.5 }),
      r.singles.map(p => { const right = x(p.cost) > W / 2; return [s("circle", { cx: x(p.cost), cy: y(p.pass), r: 4, fill: "#fff", stroke: "#17201f", "stroke-width": 1.5 }, s("title", null, `${vname(p.variant)}: ${pct(p.pass, 1)}, ${usd(p.cost * 1000)} per 1,000`)), s("text", { x: x(p.cost) + (right ? 6 : 8), y: y(p.pass) + (right ? 20 : 16), "text-anchor": right ? "end" : "start" }, vname(p.variant))]; }),
      cur && s("circle", { cx: x(cur.cost), cy: y(cur.pass), r: 5.5, fill: "#0a5a69" }, s("title", null, "This split")), dollars.map(c => s("text", { x: x(c / 1000), y: H - 18, "text-anchor": c ? "middle" : "start" }, `$${c}`)), s("text", { x: W, y: H - 3, "text-anchor": "end" }, "per 1,000 answers")));
  }

  /* ---------- settings ---------- */
  const ACTION = { "policy.set": "changed the limits", "override.request": "asked for an override", "override.approve": "approved an override", "override.revoke": "closed an override", "label.set": "labelled an answer", "label.clear": "removed a label", "threshold.set": "moved the judge's pass line", "group.dismiss": "dismissed a failure group", "group.reopen": "reopened a failure group", "group.move": "moved failures", "case.draft": "wrote an eval case", "case.accept": "added an eval case", "case.return": "returned an eval case", "route.save": "saved a route", "route.delete": "deleted a route", refused: "was refused",
    "pr.opened": "opened a pull request", "gate.passed": "passed a pull request", "gate.failed": "blocked a pull request", "baseline.accepted": "accepted a baseline", deployed: "deployed", "kb.published": "published a help article", "candidate.created": "found a failing answer", "candidate.confirmed": "wrote the expected answer", "case.updated": "updated an eval case", "alert.opened": "opened an alert", "alert.closed": "closed an alert", "setting.changed": "changed a setting", "job.dead": "gave up on a job", "job.retry": "retried a job", "job.drop": "dropped a job" };
  function settings(root) {
    const S = D.service, tabs = { activity: "Activity", monitoring: "Monitoring", jobs: "Jobs", access: "Access", integrations: "Integrations" };
    if (D.live && ui.fresh !== location.hash + me) { ui.fresh = location.hash + me; api("GET", "/api/workspace").then(p => { D.service = p.service; WS.log = p.activity.slice().reverse(); if (here()[0] === "settings") render(); }).catch(() => 0); }
    const table = (heads, rows) => h("div.wide-table", null, h("table.list", null, h("thead", null, h("tr", null, heads.map(x => h("th", { scope: "col" }, x)))), h("tbody", null, rows.map(r => h("tr", null, r.map((c, i) => i ? h("td", null, c) : h("th", { scope: "row" }, c)))))));
    const note = e => { const d = e.detail || {}, only = /allowed: (.+)$/.exec(d.why || ""); if (only) return `Only ${only[1]} can`; const why = d.why || d.summary || d.reason; return why ? plain(why) : d.from !== undefined && d.to !== undefined && !Array.isArray(d.to) ? `${d.from} to ${d.to}` : ""; };
    const views = {
      activity: () => [table(["When", "Who", "What", "Detail"], WS.log.slice().reverse().slice(0, 120).map(e => [h("time", null, when(e.at)), D.users[e.actor] ? name(e.actor) : e.actor === "github" ? "GitHub" : cap(e.actor), [ACTION[e.action] || e.action, " ", h("span.soft.mono", null, e.target)], h("span.soft", null, note(e))])), h("p.note.gap", null, D.live || S.chain ? (S.chain.ok ? "Log chain intact" : `Log chain broken at entry ${S.chain.broken_at}`) : "")],
      monitoring: () => [table(["Day", "Answers checked", "Right figures", "Right format", "Failures"], S.samples.slice().reverse().map(x => [x.day, x.n, h("span", { class: x.grounding < S.alert_below ? "state fail" : "" }, pct(x.grounding, 1)), pct(x.format, 1), x.failures])), S.alerts.length ? h("section", null, h("h2", null, "Alerts"), table(["Opened", "Right figures", "After", "Closed"], S.alerts.map(a => [a.opened, pct(a.grounding, 1), a.cause ? a.cause.summary : "", a.closed || "Open"]))) : null, S.updated_cases.length ? h("section", null, h("h2", null, "Eval cases updated"), table(["Question", "Now expects", "Now forbids"], S.updated_cases.map(u => [u.case, u.to.join(", "), u.now_forbidden.join(", ")]))) : null],
      jobs: () => table(["Job", "Status", "Attempts", "Created", "Error"], S.jobs.map(j => [`${j.kind} ${j.id}`, cap(j.status), j.attempts, when(j.created_at), j.last_error || ""])),
      access: () => table(["Action", ...["AI lead", "Engineer", "Support lead", "Admin"]], Object.entries(Engine.PERMISSIONS).map(([k, rs]) => [cap(ACTION[k] || k), ...["AI lead", "Engineer", "Support lead", "Admin"].map(r => rs.includes(r) ? "Yes" : h("span.soft", null, "No"))])),
      integrations: () => table(["Service", "Mode", "Needs"], S.integrations.map(i => [i.name, cap(i.mode), h("span.mono", null, i.env.join(" "))])),
    };
    if (!tabs[ui.tab]) ui.tab = "activity";
    fill(root, h("div.page", null, h("h1.sr", null, "Settings"), h("div.tabs", { role: "tablist" }, Object.entries(tabs).map(([k, label]) => h("button", { id: `tab-${k}`, role: "tab", "aria-selected": String(ui.tab === k), onclick: () => { ui.tab = k; render(); } }, label))), h("div", { role: "tabpanel", "aria-labelledby": `tab-${ui.tab}` }, views[ui.tab]())));
  }

  /* ---------- start ---------- */
  function signIn(message) {
    $("bar").replaceChildren(); me = null;
    fill($("main"), h("form.signin.stack", { onsubmit: async e => { e.preventDefault(); try { await api("POST", "/api/session", { token: $("token").value }); start(); } catch (x) { fill($("why"), x.message); } } }, h("h1", null, "Plumbline"), h("label.field", null, h("span", null, "Access token"), h("input", { id: "token", type: "password", autocomplete: "current-password", required: true })), h("p.err", { id: "why", role: "alert" }, message && message !== "Sign in first." ? message : ""), h("button.btn.main", null, "Sign in")));
    $("token").focus();
  }
  async function start() {
    if (boot) load(boot);
    else {
      fill($("main"), h("div.none", null, "Loading"));
      try { me = me || "maya"; load(await api("GET", "/api/workspace")); }
      catch (e) { if (e.status === 401) return signIn(e.message); return fill($("main"), h("div.none", null, h("p", null, "Can't reach the server."), h("button.btn", { onclick: start }, "Try again"))); }
    }
    render();
  }
  window.addEventListener("hashchange", () => { if (D) { ui.groupOpen = ui.groupOpen && here()[0] === "production"; ui.open = ui.open && here()[0] === "compare"; ui.keys = null; render(); } });
  let width = document.documentElement.clientWidth, sizing;
  window.addEventListener("resize", () => { clearTimeout(sizing); sizing = setTimeout(() => { const w = document.documentElement.clientWidth; if (w !== width && D && me && ["compare", "gate", "judge", "production", "routing"].includes(here()[0]) && !ui.form && !ui.asking) render(); width = w; }, 150); });
  start();
})();
