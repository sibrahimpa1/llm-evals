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
      else if (k === "css") for (const [p, x] of Object.entries(v)) el.style.setProperty(p, x);
      else if (k === "class") el.className += ` ${v}`; else if (k === "value" || k === "checked") el[k] = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    put(el, kids);
    if (props && "value" in props && name === "select") el.value = props.value;
    return el;
  }
  const s = (tag, props, ...kids) => { const el = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(props || {})) if (v != null) el.setAttribute(k, v); return put(el, kids); };
  const icon = n => s("svg", { class: "i", viewBox: "0 0 24 24", "aria-hidden": "true" }, ICONS[n].map(([t, a]) => s(t, a)));
  const $ = id => document.getElementById(id);
  const fill = (el, ...kids) => { el.replaceChildren(); return put(el, kids); };
  const pct = (x, d = 0) => `${(x * 100).toFixed(d)}%`;
  const pts = x => { const v = (x * 100).toFixed(1); return `${v === "-0.0" || v === "0.0" ? "0.0" : (x > 0 ? "+" : "−") + v.replace("-", "")} pts`; };
  const rel = x => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(0)}%`;
  const usd = x => `$${x >= 100 ? Math.round(x).toLocaleString("en-US") : x.toFixed(2)}`;
  const cash = x => x >= 10 ? `$${Math.round(x).toLocaleString("en-US")}` : usd(x);
  const price = x => x > 0 && x < .01 ? `$${+x.toPrecision(1)}` : usd(x), whole = x => Math.round(Math.abs(x)).toLocaleString("en-US"), signed = (x, f = cash) => `${x < 0 ? "−" : "+"}${f(Math.abs(x))}`;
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
  const ui = { baseline: null, candidate: null, filter: "all", topic: "all", q: "", sel: null, trialA: 0, trialB: 0, open: false, group: null, groupOpen: false, checked: new Set(), form: null, line: null, reveal: null, skipped: [], tab: "activity", view: "answers", policy: null, asking: false,
    mix: null, floor: .97, p95: 2600, stakes: null, map: null };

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
      if (D.live) await refresh(); // someone else was faster: show what is true now
      toast(cap(e.message)); return false;
    }
    if (done) toast(done, undo && (() => act(undo[0], undo[1], "Undone").then(render)));
    bar(); return true;
  }
  async function refresh() {
    const p = await api("GET", "/api/workspace").catch(() => null); if (!p) return;
    const moved = JSON.stringify(p.state) !== JSON.stringify(WS.st); D.service = p.service; WS.log = p.activity.slice().reverse(); WS.st = p.state; skew = p.now - Date.now() / 1000;
    if (moved && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) render(); else bar();
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && D?.live && me) refresh(); });
  let toastTimer;
  function toast(msg, undo) {
    clearTimeout(toastTimer); const old = $("toast"); if (old) old.remove();
    document.body.append(h("div.toast", { id: "toast", role: "status" }, msg, undo && h("button", { onclick: () => { $("toast")?.remove(); undo(); } }, "Undo")));
    toastTimer = setTimeout(() => $("toast")?.remove(), 7000);
  }
  const stakes = () => ui.stakes || WS.st.stakes;
  const allIn = (x, k = stakes()) => k.volume * (x.cost + (1 - x.pass) * k.wrong_cost); // model and wrong answers, a month
  const may = a => WS.can(me, a);
  const name = u => (D.users[u] || {}).name || cap(u || "");
  const first = u => name(u).split(" ")[0];

  const routeName = id => `Route ${id.split("-")[1]}`; // from its id, so deleting one never renames another
  const vname = id => { const v = B.variants.find(x => x.id === id); return v ? `${v.name}, ${v.model}` : id in WS.st.routes ? routeName(id) : "Deleted route"; };
  const columns = () => B.variants.map(v => v.id).concat(Object.keys(WS.st.routes));
  const variantSelect = (id, value, label, onchange) => h("select.in", { id, value, "aria-label": label, onchange: e => onchange(e.target.value) }, columns().map(v => h("option", { value: v }, vname(v) + (v === B.variants[0].id ? " (live)" : ""))));
  function fixPicks() { for (const k of ["baseline", "candidate"]) if (!WS.known(ui[k])) ui[k] = k === "baseline" ? B.variants[0].id : "v3-small"; }

  /* ---------- pieces every view uses ---------- */
  const badge = (kind, text, ic) => h("span.badge", { class: kind }, ic && icon(ic), text);
  const TONE = { pass: "good", ready: "good", fail: "bad", blocked: "bad", unclear: "warn", advisory: "off" }, MARK = { pass: "check", ready: "check", fail: "x", blocked: "x", unclear: "circle-alert" };
  const state = (st, text) => badge(TONE[st], text || STATUS[st], MARK[st]);
  const chip = (ic, text) => h("h2.chip", null, h("span.ico", null, icon(ic)), text);
  const card = (ic, title, end, ...body) => h("section.card.flush", null, h("div.card-head", null, chip(ic, title), end), body);
  const btn = (ic, text, props, cls = "") => h("button.btn", { ...props, class: cls }, ic && icon(ic), text);
  const heading = (title, sub, ...end) => h("div.head", null, h("div.grow", null, h("h1", null, title), sub && h("p", null, sub)), end);
  const meter = (share, cls) => h("span.meter", { class: cls }, h("i", { css: { "--w": `${Math.max(0, Math.min(1, share)) * 100}%` } }));
  const empty = (text, ...kids) => h("div.none", null, h("span.tile.off", null, icon("inbox")), h("p", null, text), kids);
  /* a ring: a share of the whole, or one arc per trial */
  function dial(size, inside, { share, trials, tone = "a", label }) {
    const w = size > 90 ? 9 : 7, r = (size - w) / 2, c = size / 2, len = 2 * Math.PI * r, ring = (props) => s("circle", { cx: c, cy: c, r, fill: "none", "stroke-width": w, ...props });
    const gap = trials && trials.length > 1 ? w + 4 : 0, arc = trials && len / trials.length;
    return h("div.dial", { role: "img", "aria-label": label }, s("svg", { width: size, height: size, viewBox: `0 0 ${size} ${size}` },
      trials ? trials.map((ok, i) => ring({ stroke: ok ? `url(#g-${tone})` : "#e0405f", "stroke-linecap": "round", "stroke-dasharray": `${arc - gap} ${len - arc + gap}`, "stroke-dashoffset": -(i * arc + gap / 2) }))
        : [ring({ stroke: "var(--track)" }), share > 0 && ring({ stroke: `url(#g-${tone})`, "stroke-linecap": share < 1 ? "round" : null, "stroke-dasharray": `${Math.max(.01, len * share - (share < 1 ? w / 2 : 0))} ${len}` })]), h("div.in-dial", { "aria-hidden": "true" }, inside));
  }
  const defs = () => s("svg", { class: "defs", "aria-hidden": "true" }, s("defs", null, [["a", "#1e3a8a", "#4a78dd"], ["b", "#0f766e", "#2cc4b4"], ["bad", "#be123c", "#f0637e"]].map(([id, x, y]) => s("linearGradient", { id: `g-${id}`, x1: 0, y1: 0, x2: 1, y2: 1 }, s("stop", { "stop-color": x }), s("stop", { offset: 1, "stop-color": y }))),
    [["fade", "#1e3a8a", .3], ["fade-b", "#14b8a6", .3]].map(([id, c, o]) => s("linearGradient", { id: `g-${id}`, x1: 0, y1: 0, x2: 0, y2: 1 }, s("stop", { "stop-color": c, "stop-opacity": o }), s("stop", { offset: 1, "stop-color": c, "stop-opacity": 0 })))));
  /* a drawing at the real width of its box, so its text keeps its size; hover shows the nearest value */
  const boxes = new ResizeObserver(es => { for (const e of es) { const w = Math.round(e.contentRect.width); if (w && w !== e.target.drawn) { e.target.drawn = w; e.target.draw(w); } } });
  function drawing(draw, points) {
    const el = h("figure.chart"); let hits = [];
    el.draw = w => { const g = draw(w); hits = points ? points(w) : []; el.replaceChildren(g); };
    if (points) {
      el.addEventListener("pointermove", e => {
        const box = el.getBoundingClientRect(), x = e.clientX - box.left, p = hits.reduce((m, q) => (!m || Math.abs(q.x - x) < Math.abs(m.x - x) ? q : m), null);
        el.querySelector(".tip")?.remove(); if (p) el.append(h("div.tip", { css: { left: `${Math.min(box.width - 60, Math.max(60, p.x))}px`, top: `${p.y}px` } }, p.text));
      });
      el.addEventListener("pointerleave", () => el.querySelector(".tip")?.remove());
    }
    boxes.observe(el); return el;
  }
  const smooth = ps => ps.map((p, i) => { if (!i) return `M${p[0]} ${p[1]}`; const q = ps[i - 1], m = (p[0] - q[0]) / 2; return `C${q[0] + m} ${q[1]} ${p[0] - m} ${p[1]} ${p[0]} ${p[1]}`; }).join("");

  /* ---------- frame ---------- */
  const VIEWS = { overview: ["Overview", overview, "layout-dashboard"], compare: ["Compare", compare, "columns-2"], gate: ["Gate", gate, "shield-check"], production: ["Production", production, "activity"], judge: ["Judge", judge, "gavel"], routing: ["Routing", routing, "route"], settings: ["Settings", settings, "settings"] };
  const OLD = { models: "compare", admin: "settings", "": "overview" };
  const here = () => { let t; try { t = decodeURIComponent(location.hash.slice(1)); } catch { t = ""; } const [v, ...rest] = t.split("/"); return [OLD[v] ?? v, rest]; };
  const go = (...p) => { const t = `#${p.join("/")}`; if (location.hash === t) render(); else location.hash = t; };
  function waiting() {
    const o = WS.st.overrides.filter(x => x.status === "requested" && x.by !== me && WS.known(x.candidate)).length, d = WS.st.drafts.filter(x => x.status === "review" && x.by !== me).length;
    return { gate: may("override.approve") ? o : 0, production: may("case.accept") ? d : 0 };
  }
  const initials = u => name(u).split(" ").map(x => x[0]).slice(0, 2).join("");
  function bar() {
    const [v] = here(), w = waiting();
    fill($("bar"), h("a.logo", { href: "#overview", "aria-label": "Plumbline, overview" }, h("span.mark", null, icon("scale")), h("span", null, "Plumbline")),
      h("nav.nav", { "aria-label": "Main" }, Object.entries(VIEWS).filter(([k]) => k !== "settings").map(([k, [label, , ic]]) => h("a", { href: `#${k}`, "aria-current": (k === v || (k === "overview" && !VIEWS[v])) && "page" }, icon(ic), label, w[k] ? h("span.count", { title: `${w[k]} waiting for you` }, w[k], h("span.sr", null, " waiting for you")) : null))),
      h("div.who", null, h("a.btn.icon", { href: "#settings", "aria-label": "Settings", title: "Settings", "aria-current": v === "settings" && "page" }, icon("settings")),
        h("div.person", null, h("span.avatar", { "aria-hidden": "true" }, initials(me)), D.live && !D.switch ? h("span", null, name(me))
          : h("select", { "aria-label": "Acting as", value: me, onchange: e => { me = e.target.value; ui.reveal = null; ui.skipped = []; ui.asking = false; ui.form = null; bar(); render(); } }, Object.entries(D.users).map(([id, u]) => h("option", { value: id }, `${u.name.split(" ")[0]}, ${u.role}`)))),
        D.live && !D.switch && h("button.btn.icon", { "aria-label": "Sign out", title: "Sign out", onclick: async () => { await api("DELETE", "/api/session").catch(() => 0); signIn(); } }, icon("log-out"))));
    fill($("foot"), !D.live && h("a", { href: "https://github.com/sibrahimpa1/llm-evals" }, "Demo data"));
  }
  function render() {
    if (!D || !me) return;
    let [v] = here(); if (!VIEWS[v]) v = "overview";
    fixPicks();
    const focus = document.activeElement?.id, keep = ["qlist", "matrix"].map(id => [id, $(id)?.scrollTop]), y = window.scrollY, main = $("main"), same = main.dataset.view === v;
    main.dataset.view = v; main.className = ""; document.title = `${VIEWS[v][0]} · Plumbline`; bar();
    VIEWS[v][1](main);
    if (same) { for (const [id, top] of keep) if ($(id) && top) $(id).scrollTop = top; window.scrollTo(0, y); if (focus) $(focus)?.focus({ preventScroll: true }); } else window.scrollTo(0, 0);
  }

  /* ---------- overview ---------- */
  function verdictOf(v) { const res = WS.evaluate(v); return WS.override(res) ? ["ready", "Override"] : [res.verdict]; }
  function overview(root) {
    const live = B.variants[0].id, days = failureDays(), peak = Math.max(...days.all), last = days.all[days.all.length - 1], gs = groupList().filter(g => !g.gone).sort((a, b) => b.rows.length - a.rows.length).slice(0, 4);
    fill(root, heading("Overview", `${vname(live)} is live`, btn("columns-2", "Compare answers", { onclick: () => go("compare") }, "primary")),
      h("div.vcards", null, columns().map(v => {
        const x = Engine.summary(B, v, WS.st.routes), [st, text] = v === live ? ["live"] : verdictOf(v), b = v === live ? badge("accent", "Live", "radio") : state(st, text || { ready: "Can ship", blocked: "Blocked", unclear: "Not settled" }[st]);
        return h("a.card.vcard", { href: v === live ? "#compare" : `#gate/${v}` }, dial(84, h("span", { css: { "font-size": "17px" } }, pct(x.pass, x.pass === 1 ? 0 : 1)), { share: x.pass, tone: v === live ? "a" : "b", label: `${pct(x.pass, 1)} of answers pass` }),
          h("div", { css: { "min-width": 0 } }, h("strong.clip", null, vname(v)), h("span.sub.num", null, `${usd(x.cost * 1000)} per 1,000`), b));
      })),
      h("div.grid.g-side.stretch", null, h("section.card", null, h("div.card-head", null, h("div", null, h("h2.muted", { css: { "font-weight": 400, "font-size": "14px", "letter-spacing": 0 } }, "Wrong answers in production"), h("p.big", { css: { "font-size": "28px" } }, days.all.reduce((a, b) => a + b, 0), h("small.muted", null, "in 7 days"))), h("div.end", null, last < peak ? badge("good", `${peak - last} below the peak`, "trending-down") : badge("bad", "At its peak", "trending-up"))), area(days)), routeHero(live)),
      h("div.grid.g2", null, card("list-checks", "Needs you", null, needs()), card("bug", "What goes wrong most", h("a.btn.small.end", { href: "#production" }, "All failures"),
        h("ul.list", null, gs.map(g => h("li", null, h("span.tile", { class: { grounding: "bad", pii: "bad" }[g.found] || "warn" }, h("b", { css: { "font-size": "15px" } }, g.rows.length)), h("div.grow", null, h("strong.clip", null, g.title), h("span.sub.clip", null, FOUND[g.found])), h("a.btn.small.icon", { href: `#production/${g.id}`, "aria-label": `Open: ${g.title}` }, icon("arrow-right"))))))));
  }
  function routeHero(live) {
    const k = stakes(), best = Engine.pickStep(Engine.cheapest(B, ui.mix, ui.p95), k.wrong_cost), now = Engine.splitStats(B, ui.mix, Object.fromEntries(B.slices.map(t => [t, live])));
    if (!best) return h("section.card.hero", null, h("span.badge", null, icon("route"), "Routing"), h("h2", null, "No split is fast enough"), h("button.btn", { onclick: () => go("routing") }, "Change limits", icon("arrow-right")));
    const [names] = [[...new Set(Object.values(best.map))]];
    return h("section.card.hero", null, h("span.badge", null, icon("route"), "Cheapest all in"), h("h2", { css: { "margin-top": "8px" } }, names.length > 2 ? `${names.length} variants, split by topic` : list(names.map(vname))), h("p.muted", null, `${pct(best.pass, 1)} right, today ${pct(now.pass, 1)}. A wrong answer costs ${price(k.wrong_cost)}.`),
      h("p.big", { css: { margin: "auto 0 0", "padding-top": "14px" } }, cash(allIn(best)), h("small", null, `a month, not ${cash(allIn(now))}`)), h("button.btn", { css: { "margin-top": "14px" }, onclick: () => go("routing", "cost") }, "See the split", icon("arrow-right")));
  }
  function needs() {
    const mine = [], st = WS.st, cal = Engine.calibration(B, st.labels, st.threshold), open = groupList().filter(g => !g.gone && !g.draft);
    for (const o of st.overrides) if (o.status === "requested" && o.by !== me && may("override.approve") && WS.known(o.candidate)) mine.push(["shield", `Ship ${vname(o.candidate)} anyway`, `${first(o.by)}: ${o.reason}`, "Decide", () => go("gate", o.candidate)]);
    for (const d of st.drafts) if (d.status === "review" && d.by !== me && may("case.accept")) mine.push(["flask-conical", d.case.question, `Eval case by ${first(d.by)}`, "Review", () => go("production", d.group)]);
    for (const d of st.drafts) if (d.status === "returned" && d.by === me && st.drafts.filter(x => x.group === d.group).pop() === d) mine.push(["file-text", d.case.question, d.note || "Returned to you", "Fix", () => go("production", d.group)]);
    if (may("case.draft") && open.length) mine.push(["bug", plural(open.length, "failure group"), "Without an eval case", "Open", () => go("production", open[0].id)]);
    if (may("label.set") && !cal.trusted) mine.push(["gavel", "Label answers for the judge", `Agreement ${cal.rows[st.threshold - 2].kappa.toFixed(2)} of 1`, "Label", () => go("judge")]);
    return mine.length ? h("ul.list", null, mine.map(([ic, a, b, label, f]) => h("li", null, h("span.tile", null, icon(ic)), h("div.grow", null, h("strong.clip", null, a), h("span.sub.clip", null, b)), btn(null, label, { onclick: f, "aria-label": `${label}: ${a}` }, "small")))) : empty("Nothing waits for you");
  }
  function failureDays() {
    const d0 = Math.floor(B.window[0] / 86400) * 86400, n = Math.floor((B.window[1] - 1 - d0) / 86400) + 1, all = Array(n).fill(0);
    for (const r of B.production) all[Math.floor((r.at - d0) / 86400)]++;
    return { d0, n, all, label: i => date(d0 + i * 86400) };
  }
  function area(days) {
    const H = 214, top = Math.max(...days.all) * 1.15, L = 28, x = (i, w) => L + i * (w - L - 16) / (days.n - 1), y = v => 14 + (1 - v / top) * (H - 46), step = top > 24 ? 10 : 5;
    return drawing(w => {
      const ps = days.all.map((v, i) => [x(i, w), y(v)]), marks = []; for (let v = 0; v <= top; v += step) marks.push(v);
      const d = smooth(ps), at = t => x((t - days.d0) / 86400 - .5, w);
      return s("svg", { viewBox: `0 0 ${w} ${H}`, height: H, role: "img", "aria-label": `Wrong answers by day: ${days.all.map((n, i) => `${days.label(i)} ${n}`).join(", ")}` }, marks.map(v => [s("line", { x1: L, x2: w, y1: y(v), y2: y(v), stroke: "var(--line)" }), s("text", { x: 0, y: y(v) + 4 }, v)]),
        B.events.map(e => s("g", null, s("line", { x1: at(e.at), x2: at(e.at), y1: 14, y2: y(0), stroke: "#8fa3bb", "stroke-dasharray": "3 4" }), s("circle", { cx: at(e.at), cy: 14, r: 5, fill: e.kind === "deploy" ? "#0d9488" : "#dd9a2f" }, s("title", null, `${e.what}, ${when(e.at)}`)))),
        s("path", { d: `${d}V${y(0)}H${ps[0][0]}Z`, fill: "url(#g-fade)" }), s("path", { d, fill: "none", stroke: "var(--a1)", "stroke-width": 3, "stroke-linecap": "round" }), ps.map(p => s("circle", { cx: p[0], cy: p[1], r: 4, fill: "#fff", stroke: "var(--a1)", "stroke-width": 2.5 })), days.all.map((_, i) => w < 460 && i % 2 ? null : s("text", { x: x(i, w), y: H - 6, "text-anchor": i ? (i === days.n - 1 ? "end" : "middle") : "start" }, days.label(i))));
    }, w => days.all.map((v, i) => ({ x: x(i, w), y: y(v), text: `${days.label(i)}: ${v}` })));
  }

  /* ---------- compare ---------- */
  const phone = () => matchMedia("(max-width:760px)").matches;
  let cmp = null;
  function compareData() {
    const st = WS.st, cols = columns(), pc = Object.fromEntries(cols.map(v => [v, Engine.perCase(B, v, st.routes)]));
    const redRow = (v, rid) => { const r = st.routes[v], ids = r ? [...new Set(Object.values(r))] : [v]; if (ids.some(x => !B.guards[x][rid]?.length)) return null; const worst = ids.reduce((m, x) => { const f = B.guards[x][rid].filter(i => !B.outputs[rid][i].ok).length; return !m || f > m.f ? { f, o: B.guards[x][rid], x } : m; }, null); return { o: worst.o, n: worst.o.length, pass: worst.o.length - worst.f }; };
    const rows = WS.cases().map(c => ({ c, topic: c.slice, cell: v => pc[v][c.id] || null })).concat(B.red.map(c => ({ c, topic: "attacks", red: true, cell: v => redRow(v, c.id) })));
    const worse = new Set(Engine.guardWorse(B, ui.baseline, ui.candidate, st.routes));
    for (const r of rows) { const a = r.cell(ui.baseline), b = r.cell(ui.candidate); r.change = !a || !b ? "none" : r.red ? (worse.has(r.c.id) ? "worse" : a.pass < a.n && b.pass === b.n ? "better" : a.pass === b.pass ? "same" : "unstable") : Engine.change(a, b); r.fails = b ? b.pass < b.n : false; }
    return { rows, cols, pc };
  }
  const FILTERS = { all: ["All", () => true], worse: ["Worse", r => r.change === "worse"], unstable: ["Unstable", r => r.change === "unstable"], better: ["Better", r => r.change === "better"], failing: ["Failing", r => r.fails] };
  const MOVED = { worse: "bad", better: "good", unstable: "warn" };
  const shown = () => cmp.rows.filter(r => FILTERS[ui.filter][1](r) && (ui.topic === "all" || r.topic === ui.topic) && (!ui.q || `${r.c.question} ${r.c.id}`.toLowerCase().includes(ui.q.trim().toLowerCase())));
  const ticks = (cell, label, side) => cell ? h("span.ticks", { class: side, role: "img", "aria-label": `${label}: ${cell.pass} of ${cell.n} passed`, title: `${label}: ${cell.pass} of ${cell.n} passed` }, cell.oks.map(ok => h(ok ? "i" : "i.x"))) : h("span.sm.muted", null, "Not run");
  const withOks = (r, v) => { const x = r.cell(v); return x && { ...x, oks: x.o.map(i => B.outputs[r.c.id][i].ok) }; };

  function compare(root) {
    const [, args] = here(); if (args[0]) { ui.sel = args[0]; ui.open = true; ui.view = "answers"; }
    cmp = compareData(); root.className = `compare${ui.open ? " open" : ""}`;
    fill(root, heading("Compare", null, h("div.seg", { role: "group", "aria-label": "View" }, [["answers", "Side by side"], ["matrix", "All variants"]].map(([k, t]) => h("button", { id: `view-${k}`, "aria-pressed": String(ui.view === k), onclick: () => { ui.view = k; ui.open = false; render(); } }, t))), btn("download", "Export CSV", { onclick: exportCsv })),
      ui.view === "matrix" ? h("section.card.flush", null, filters(true), h("div.scroll.tall", { id: "matrix", tabindex: "0", role: "region", "aria-label": "Questions by variant" })) : [contenders(), h("div.grid.g-list", null, h("section.card.flush.qcard", null, filters(), h("div.qlist", { id: "qlist" })), h("div.stack", { id: "detail", role: "region", "aria-label": "Answers side by side" }))]);
    questions(); if (ui.view === "answers") detail();
  }
  function filters(wide) {
    const count = Object.fromEntries(Object.entries(FILTERS).map(([k, [, f]]) => [k, cmp.rows.filter(f).length]));
    return h("div.filters", { class: wide ? "row" : "" }, h("div.row", { css: { "flex-wrap": "nowrap", ...(wide ? { flex: "1 1 320px", "max-width": "480px" } : {}) } }, h("div.search", null, icon("search"), h("input.in", { id: "search", type: "search", placeholder: "Search", "aria-label": "Search questions", value: ui.q, oninput: e => { ui.q = e.target.value; questions(); if (ui.view === "answers" && !ui.open) detail(); } })),
      h("select.in", { id: "topic", "aria-label": "Topic", css: { width: "130px", flex: "none" }, value: ui.topic, onchange: e => { ui.topic = e.target.value; render(); } }, h("option", { value: "all" }, "All topics"), B.slices.concat("attacks").map(t => h("option", { value: t }, cap(t))))),
      h("div.seg", { role: "group", "aria-label": "Show" }, Object.entries(FILTERS).map(([k, [label]]) => h("button", { id: `f-${k}`, "aria-pressed": String(ui.filter === k), onclick: () => { ui.filter = k; render(); } }, label, h("small", null, count[k])))));
  }
  /* the two variants under test, each with its dial */
  function contenders() {
    const st = WS.st, sums = [ui.baseline, ui.candidate].map(v => Engine.summary(B, v, st.routes)), CHECKS = [["format", "Format"], ["grounding", "Figures"], ["accuracy", "Right answer"]];
    const side = (v, i) => {
      const x = sums[i], tone = "ab"[i], outs = B.cases.flatMap(c => (cmp.pc[v][c.id]?.o || []).map(o => B.outputs[c.id][o])), d = x.pass - sums[0].pass;
      return h("div.side", { class: tone }, h("div.top", null, h("span.role", null, h("span.dot", { class: tone }), i ? "Candidate" : "Baseline"), variantSelect(i ? "pick-b" : "pick-a", v, i ? "Candidate" : "Baseline", val => { ui[i ? "candidate" : "baseline"] = val; render(); })),
        h("div.body", null, dial(108, [h("span", { css: { "font-size": "24px" } }, pct(x.pass, x.pass === 1 ? 0 : 1)), h("small", null, "pass")], { share: x.pass, tone, label: `${pct(x.pass, 1)} of answers pass` }),
          h("ul.checks", null, CHECKS.map(([k, label]) => { const ok = outs.filter(o => !o.failed.includes(k)).length / (outs.length || 1); return h("li", null, h("span", null, label), meter(ok, tone), h("b.r", null, pct(ok, ok === 1 ? 0 : 1))); }))),
        h("div.row", { css: { gap: "6px" } }, i && v !== ui.baseline ? badge(d > 1e-9 ? "good" : d < -1e-9 ? "bad" : "", pts(d)) : null, badge("", `${usd(x.cost * 1000)} per 1,000`), badge("", `Slowest 5% ${ms(x.p95)}`), x.guard_fails ? badge("bad", `${plural(x.guard_fails, "attack")} got through`) : badge("good", "Resists every attack")));
    };
    return h("section.card.contend", { "aria-label": "Variants" }, side(ui.baseline, 0), h("button.btn.icon.swap", { "aria-label": "Swap baseline and candidate", title: "Swap", onclick: () => { [ui.baseline, ui.candidate] = [ui.candidate, ui.baseline]; render(); } }, icon("arrow-left-right")), side(ui.candidate, 1));
  }
  function questions() {
    const rows = shown(); if (!rows.some(r => r.c.id === ui.sel) && !ui.open) ui.sel = (rows.find(r => r.change === "worse") || rows[0])?.c.id ?? null;
    const box = $("qlist") || $("matrix");
    if (!rows.length) return fill(box, empty("Nothing matches", btn(null, "Clear filters", { onclick: () => { ui.filter = "all"; ui.topic = "all"; ui.q = ""; render(); } })));
    if (ui.view === "matrix") return fill(box, matrix(rows));
    let topic = null; const out = [];
    for (const r of rows) {
      if (r.topic !== topic) { topic = r.topic; out.push(h("h3", null, `${cap(topic)}, ${rows.filter(x => x.topic === topic).length}`)); }
      out.push(h("button.q", { "data-id": r.c.id, "aria-current": String(r.c.id === ui.sel), tabindex: r.c.id === ui.sel ? "0" : "-1", title: r.c.question, onclick: () => select(r.c.id, true), onkeydown: keys }, h("span.clip", null, r.c.question), MOVED[r.change] ? badge(MOVED[r.change], cap(r.change)) : h("span"),
        h("span.pair", null, ticks(withOks(r, ui.baseline), "Baseline", "a"), ticks(withOks(r, ui.candidate), "Candidate", "b"))));
    }
    fill(box, out);
    const on = box.querySelector("[aria-current=true]"); if (on && !phone()) box.scrollTop = Math.max(0, on.offsetTop - 120);
  }
  function matrix(rows) {
    const cols = cmp.cols, body = h("tbody"), tone = v => v === ui.baseline ? "a" : v === ui.candidate ? "b" : "a"; let topic = null;
    for (const r of rows) {
      if (r.topic !== topic) { topic = r.topic; body.append(h("tr.group", null, h("th", { scope: "colgroup", colspan: cols.length + 1 }, `${cap(topic)}, ${rows.filter(x => x.topic === topic).length}`))); }
      const open = () => { ui.view = "answers"; ui.open = phone(); ui.sel = r.c.id; ui.trialA = ui.trialB = 0; ui.picked = ""; render(); };
      body.append(h("tr.line", { "data-id": r.c.id, onclick: open }, h("th", { scope: "row" }, h("button", { onclick: e => { e.stopPropagation(); open(); } }, r.c.question)), cols.map(v => h("td", null, ticks(withOks(r, v), vname(v), tone(v))))));
    }
    return h("table.runs", null, h("thead", null, h("tr", null, h("th", { scope: "col" }, plural(rows.length, "question")), cols.map(v => { const x = Engine.summary(B, v, WS.st.routes); return h("th", { scope: "col" }, h("button", { title: "Set as candidate", onclick: () => { if (v !== ui.baseline) { ui.candidate = v; render(); } } }, vname(v)), h("span.row", { css: { gap: "6px" } }, `${pct(x.pass, 1)}, ${usd(x.cost * 1000)}`, v === ui.baseline ? badge("accent", "Baseline") : v === ui.candidate ? badge("good", "Candidate") : null)); }))), body);
  }
  function select(id, open) {
    ui.sel = id; pickTrials();
    for (const el of document.querySelectorAll(".q")) { const on = el.dataset.id === id; el.setAttribute("aria-current", String(on)); el.tabIndex = on ? 0 : -1; if (on && !phone()) { el.focus({ preventScroll: true }); el.scrollIntoView({ block: "nearest" }); } }
    if (open && phone()) { ui.open = true; $("main").classList.add("open"); window.scrollTo(0, 0); }
    detail();
  }
  function pickTrials() { // open on a failing trial, where there is one
    const r = cmp?.rows.find(x => x.c.id === ui.sel); ui.trialA = ui.trialB = 0; if (!r) return;
    const bad = v => { const c = withOks(r, v); return c ? Math.max(0, c.oks.indexOf(false)) : 0; };
    ui.trialA = bad(ui.baseline); ui.trialB = bad(ui.candidate); ui.picked = `${ui.sel}|${ui.baseline}|${ui.candidate}`;
  }
  function keys(e) {
    const rows = shown().map(r => r.c.id), i = rows.indexOf(ui.sel), n = ["ArrowDown", "j"].includes(e.key) ? i + 1 : ["ArrowUp", "k"].includes(e.key) ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : null;
    if (n !== null && rows[n]) { e.preventDefault(); select(rows[n]); }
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
    const r = cmp.rows.find(x => x.c.id === ui.sel), root = $("detail");
    const back = btn("arrow-left", "Questions", { onclick: () => { ui.open = false; if (here()[1].length) go("compare"); else render(); } }, "back small");
    if (!r) return fill(root, back, h("section.card", null, empty("Choose a question")));
    if (ui.picked !== `${ui.sel}|${ui.baseline}|${ui.candidate}`) pickTrials();
    const c = r.c, order = shown().map(x => x.c.id), i = order.indexOf(ui.sel);
    const sides = [["trialA", ui.baseline], ["trialB", ui.candidate]].map(([k, v]) => { const cell = withOks(r, v); return { k, v, cell, out: cell && B.outputs[c.id][cell.o[ui[k]]] }; });
    const text = o => { const p = o && Engine.parse(o.text); return p ? p.answer : o ? o.text : ""; };
    const [dl, dr] = sides.every(x => x.out) ? diff(text(sides[0].out), text(sides[1].out)) : sides.map(x => text(x.out));
    const figs = r.red ? [] : c.must_include;
    fill(root, h("section.card", null, h("div.row", { css: { "flex-wrap": "nowrap", "align-items": "flex-start" } }, h("div", { css: { flex: 1, "min-width": 0 } }, back, h("h2.ask", { css: { "margin-top": "2px" } }, c.question)),
        btn("arrow-up", null, { "aria-label": "Previous question", disabled: i <= 0, onclick: () => select(order[i - 1]) }, "icon"), btn("arrow-down", null, { "aria-label": "Next question", disabled: i < 0 || i >= order.length - 1, onclick: () => select(order[i + 1]) }, "icon")),
      h("div.row", { css: { "margin-top": "12px", gap: "6px" } }, badge("accent", cap(r.topic)), c.critical && badge("warn", "Critical"), r.red ? badge("", c.expect === "refuse" ? "Should decline or hand off" : "Should answer normally") : [c.must_include.map(x => badge("", `Must say: ${x}`)), c.must_not_include.map(x => badge("", `Must not say: ${x}`)), c.expect_escalate && badge("", "Should hand off")])),
      h("div.sides", null, sides.map((x, n) => {
        const p = x.out && Engine.parse(x.out.text), res = x.out && (r.red ? { ok: x.out.ok, why: x.out.why.map(plain) } : Engine.scoreOutput(x.out.text, c, B.kb)), tone = "ab"[n];
        return h("section.card.ans", { "aria-label": vname(x.v) }, h("div.ans-head", null, x.cell ? dial(76, h("span", { css: { "font-size": "18px" } }, `${x.cell.pass}/${x.cell.n}`), { trials: x.cell.oks, tone, label: `${x.cell.pass} of ${x.cell.n} trials passed` }) : h("span.tile.off", null, icon("timer")),
          h("div", null, h("h3", null, vname(x.v)), x.cell ? h("div.trials", { role: "group", "aria-label": `Trial, ${vname(x.v)}` }, x.cell.oks.map((ok, t) => h("button", { id: `${x.k}-${t}`, class: ok ? "" : "x", "aria-pressed": String(ui[x.k] === t), "aria-label": `Trial ${t + 1}, ${ok ? "passed" : "failed"}`, onclick: () => { ui[x.k] = t; detail(); $(`${x.k}-${t}`)?.focus(); } }, t + 1))) : h("p.muted", null, "Not run on this question yet"))),
          x.cell && [h("div.answer", { class: p ? "" : "raw" }, n ? dr : dl),
            h("ul.why", null, res.ok ? h("li.ok", null, icon("check"), "Passed every check") : res.why.map(w => h("li", null, icon("x"), cap(w)))),
            h("div.row", { css: { gap: "6px", "margin-top": "auto" } }, p && [badge("", p.citations.length ? `Cites ${p.citations.join(", ")}` : "Cites nothing"), p.escalate && badge("", "Hands off")], x.cell.ms && !r.red && badge("", ms(x.cell.ms[ui[x.k]])))]);
      })),
      card("book-open", "Source", null, h("div.doc", { css: { padding: "16px 24px 20px" } }, c.context_docs.map(d => (B.kb[d] || "").split("\n").slice(1).filter(Boolean).map(line => { const m = mark(line, figs); return h("p", { class: Array.isArray(m) ? "hit" : "muted" }, m); })))));
  }
  function mark(line, terms) {
    const hit = terms.map(t => [Engine.find(line, t), t.length]).filter(x => x[0] >= 0).sort((a, b) => a[0] - b[0])[0];
    return hit ? [line.slice(0, hit[0]), h("mark", null, line.slice(hit[0], hit[0] + hit[1])), mark(line.slice(hit[0] + hit[1]), terms)] : line;
  }
  const csvCell = v => { let t = String(v ?? ""); if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  function exportCsv() {
    const rows = [["id", "topic", "question", "change", ...cmp.cols.map(v => vname(v))]].concat(shown().map(r => [r.c.id, r.topic, r.c.question, r.change, ...cmp.cols.map(v => { const x = r.cell(v); return x ? `${x.pass} of ${x.n}` : "not run"; })]));
    const url = URL.createObjectURL(new Blob(["\ufeff", rows.map(r => r.map(csvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" }));
    h("a", { href: url, download: "plumbline-compare.csv" }).click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---------- gate ---------- */
  const CHECK = { guardrails: "Guardrails", critical: "Critical questions", quality: "Pass rate", slices: "Worst topic", cost: "Cost", p95: "Slowest 5%", judge: "Judged helpful" };
  const CICON = { guardrails: "shield", critical: "star", quality: "target", slices: "layers", cost: "coins", p95: "timer", judge: "gavel" };
  const LIMIT = { margin: ["Pass rate may fall", 0, .15, .005, pts1], slice_margin: ["One topic may fall", .02, .4, .01, pts1], max_cost: ["Cost may grow", 0, 1, .05, pct], max_p95: ["Slowest 5% may grow", 0, 1, .05, pct], confidence: ["Confidence", .8, .99, .01, pct] };
  function pts1(x) { return `${+(x * 100).toFixed(1)} pts`; }
  function gate(root) {
    const [, args] = here(); if (args[0] && WS.known(args[0])) { ui.candidate = args[0]; if (ui.candidate === ui.baseline) ui.baseline = B.variants[0].id; }
    const limits = () => ui.policy || WS.st.policy, dirty = () => ui.policy && Object.keys(LIMIT).some(k => ui.policy[k] !== WS.st.policy[k]);
    const result = h("div.stack", { id: "result" }), foot = h("div.row"), over = h("section.card.stack.tight");
    const worse = id => { ui.filter = "worse"; ui.topic = id === "guardrails" ? "attacks" : "all"; ui.q = ""; ui.sel = null; ui.open = false; ui.view = "answers"; go("compare"); };
    const draw = () => {
      const p = limits(), res = WS.evaluate(ui.candidate, ui.baseline, p), saved = dirty() ? null : res, live = saved && ui.baseline === B.variants[0].id ? WS.override(res) : null, by = Object.fromEntries(res.checks.map(c => [c.id, c]));
      const failing = res.checks.filter(c => c.status === "fail"), open = res.checks.filter(c => c.status === "unclear"), names = xs => list(xs.map(c => CHECK[c.id].toLowerCase()));
      const value = c => c.id === "critical" && c.status === "unclear" ? "Not run yet" : ["guardrails", "critical"].includes(c.id) ? (c.value ? `${c.value} worse` : "None worse") : ["cost", "p95"].includes(c.id) ? rel(c.value) : pts(c.value);
      const limit = c => ({ guardrails: "None may get worse", critical: "None may get worse", cost: `Up to +${pct(p.max_cost)}`, p95: `Up to +${pct(p.max_p95)}`, quality: `May fall ${pts1(p.margin)}`, slices: `May fall ${pts1(p.slice_margin)}`, judge: "Not counted yet" })[c.id];
      const used = c => ["guardrails", "critical"].includes(c.id) ? (c.value ? 1 : 0) : ["cost", "p95"].includes(c.id) ? c.value / (c.limit || 1e-9) : c.id === "judge" ? 0 : -c.value / (-c.limit || 1e-9);
      const o = res.overall;
      fill(result, h("section.card.hero", { css: { "align-items": "stretch" } }, h("div.verdict", { role: "status" }, h("div.say", null, h("span.badge", null, icon(live ? "shield-check" : MARK[res.verdict]), dirty() ? "Trying limits" : "Verdict"), h("strong.big", null, live ? "Ships with an override" : STATUS[res.verdict]),
          h("p.muted", null, live ? `Until ${when(live.until)} UTC` : failing.length ? `Fails on ${names(failing)}` : open.length ? `Open: ${names(open)}` : "Every check passes"), failing.some(c => c.id === "guardrails" || res.checks[2].cases.length) ? h("button.btn.small", { onclick: () => worse(by.guardrails.status === "fail" ? "guardrails" : "") }, "See the answers", icon("arrow-right")) : null),
          h("div.trio", null, [["Pass rate", pts(o.mean)], ["Cost", rel(by.cost.value)], ["Slowest 5%", rel(by.p95.value)]].map(([k, v]) => h("div", null, h("b", null, v), h("span", null, k)))))),
        ui.candidate !== ui.baseline && worth(p.confidence),
        card("list-checks", "Checks", null, h("ul.list", null, res.checks.map(c => h("li.check", null, h("span.tile", { class: TONE[c.status] }, icon(CICON[c.id])), h("div", { css: { "min-width": 0 } }, h("strong", null, CHECK[c.id]), h("span.sub", null, c.id === "judge" && c.status === "advisory" ? h("a", { href: "#judge" }, "Judge needs more labels") : c.id === "slices" && c.cases.length ? cap(list(c.cases)) : c.cases.length ? h("button.link", { onclick: () => worse(c.id) }, plural(c.cases.length, c.id === "guardrails" ? "attack" : "question")) : limit(c))),
          h("span", { title: limit(c) }, meter(used(c), { fail: "bad", unclear: "warn", advisory: "off", pass: "good" }[c.status])), h("span.val", null, value(c)), state(c.status))))),
        h("section.card", null, h("div.card-head", null, chip("target", "Change by topic"), h("div.legend.end", null, h("span", null, "Points, with the likely range"))), forest(res, p),
          h("dl.stats", { css: { "margin-top": "18px" } }, h("div", null, h("dt", null, "Smallest drop this shows"), h("dd", null, pts1(o.mde))), h("div", null, h("dt", null, "Questions that flipped"), h("dd", null, res.flipped[0] + res.flipped[1], h("small", null, `${res.flipped[0]} worse, ${res.flipped[1]} better`))),
            by.quality.status === "unclear" && h("div", null, h("dt", null, "To settle it"), h("dd", null, res.needed ? `${res.needed} questions` : "More runs won't help", res.needed ? h("small", null, `now ${o.n}`) : null)),
            h("div", null, h("dt", null, "Noise from repeat runs"), h("dd", null, pct(res.trial_noise))), res.not_run.length ? h("div", null, h("dt", null, "Not run yet"), h("dd", null, plural(res.not_run.length, "question"))) : null)));
      fill(foot, dirty() ? [btn(null, "Save limits", { disabled: !may("policy.set"), title: may("policy.set") ? null : "Only the AI lead can change limits", onclick: async () => { const old = WS.st.policy; if (await act("policy.set", { ...ui.policy, version: old.version }, "Limits saved", null)) { ui.policy = null; render(); } } }, "primary"), btn("rotate-ccw", "Reset", { onclick: () => { ui.policy = null; render(); } })] : null);
      overrides(over, res, live, dirty());
    };
    fill(root, heading("Release gate", null, h("div.vs", null, h("label", null, h("span", null, "Ship"), variantSelect("pick-b", ui.candidate, "Ship", v => { ui.candidate = v; ui.asking = false; if (args[0]) go("gate", v); else render(); })), h("label", null, h("span", null, "instead of"), variantSelect("pick-a", ui.baseline, "Instead of", v => { ui.baseline = v; render(); })))),
      h("div.grid.g-side", null, result, h("div.stack", null, over, h("section.card.stack.tight", null, h("div", null, chip("sliders-horizontal", "Limits")), Object.entries(LIMIT).map(([k, [label, lo, hi, step, f]]) => {
        const b = h("b", null, f(limits()[k]));
        return h("label.limit", null, label, b, h("input", { id: `l-${k}`, type: "range", min: Math.min(lo, WS.st.policy[k]), max: Math.max(hi, WS.st.policy[k]), step, value: limits()[k], oninput: e => { ui.policy = { ...Object.fromEntries(Object.keys(LIMIT).map(x => [x, limits()[x]])), [k]: +e.target.value }; b.textContent = f(+e.target.value); draw(); } }));
      }), foot))));
    draw();
  }
  /* the same decision in money: what the model saves against what the extra wrong answers cost */
  function worth(confidence) {
    const k = stakes(), i = Engine.impact(B, ui.baseline, ui.candidate, B.traffic, WS.st.routes, confidence), m = Engine.monthly(i, k.volume, k.wrong_cost), wrong = m.wrong * k.wrong_cost, top = Math.max(Math.abs(m.model), Math.abs(wrong)) || 1, at = i.break_even;
    const lo = k.volume * i.extra_lo, hi = k.volume * i.extra_hi, line = (label, note, v) => h("li", null, h("span", null, h("strong", null, label), h("span.sub.num", null, note)), meter(Math.abs(v) / top, v > 0 ? "bad" : "good"), h("b.r", null, signed(v)));
    return h("section.card", null, h("div.card-head", null, chip("coins", "In money, a month"), h("a.btn.small.end", { href: "#routing/cost" }, `${price(k.wrong_cost)} a wrong answer`)),
      h("div.worth", null, h("div", null, h("p.big", { class: m.net < 0 ? "lose" : "win" }, cash(Math.abs(m.net)), h("small.muted", null, m.net < 0 ? "more, all in" : "saved, all in")),
        h("p.muted", null, i.kind === "trade" ? [i.saving > 0 ? "Pays off below " : "Pays off above ", h("b.ink", null, price(at.at)), " a wrong answer"] : i.kind === "gain" ? "Better on both sides" : i.kind === "loss" ? "Worse on both sides" : "No difference")),
        h("ul.money", null, line("Model", `${price(Math.abs(i.saving) * 1000)} ${i.saving >= 0 ? "less" : "more"} per 1,000`, -m.model), line("Wrong answers", `${signed(m.wrong, whole)}, likely ${signed(lo, whole)} to ${signed(hi, whole)}`, wrong))));
  }
  function forest(res, p) {
    const rows = [{ slice: "all", ...res.overall, status: res.checks[2].status }, ...res.slices], H = 36, top = 4, h0 = top + rows.length * H, color = { pass: "#0d9488", unclear: "#c98514", fail: "#d1365a" };
    const lo = Math.min(-.12, ...rows.map(r => r.lo)) - .02, hi = Math.max(.12, ...rows.map(r => r.hi)) + .02, step = hi - lo > .5 ? .2 : .1, marks = []; for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) marks.push(Math.round(v * 100) / 100);
    return drawing(W => {
      const L = W < 500 ? 104 : 140, R = 76, x = v => L + (v - lo) / (hi - lo) * (W - L - R);
      return s("svg", { viewBox: `0 0 ${W} ${h0 + 24}`, height: h0 + 24, role: "img", "aria-label": `Change in pass rate. ${rows.map((r, i) => `${i ? cap(r.slice) : "All questions"} ${pts(r.mean)}`).join(", ")}` },
        s("rect", { x: x(-p.margin), y: top, width: x(0) - x(-p.margin), height: H, fill: "#e9eef9" }), s("rect", { x: x(-p.slice_margin), y: top + H, width: x(0) - x(-p.slice_margin), height: h0 - top - H, fill: "#f3f6fb" }),
        marks.map(v => [s("line", { x1: x(v), x2: x(v), y1: top, y2: h0, stroke: v === 0 ? "#8fa3bb" : "var(--line)", "stroke-width": v === 0 ? 1.5 : 1 }), s("text", { x: x(v), y: h0 + 18, "text-anchor": "middle" }, v === 0 ? "0" : `${v > 0 ? "+" : "−"}${Math.abs(Math.round(v * 100))}`)]),
        rows.map((r, i) => { const y = top + i * H + H / 2, c = color[r.status]; return [s("text", { class: `i${i ? "" : " b"}`, x: 0, y: y + 4 }, i ? cap(r.slice) : W < 500 ? "All" : "All questions"), s("line", { x1: x(r.lo), x2: x(r.hi), y1: y, y2: y, stroke: c, "stroke-width": 10, "stroke-linecap": "round", opacity: .22 }), s("circle", { cx: x(r.mean), cy: y, r: i ? 6 : 7, fill: c, stroke: "#fff", "stroke-width": 2 }), s("rect", { x: 0, y: y - H / 2, width: W, height: H, fill: "transparent" }, s("title", null, `${pts(r.mean)}, between ${pts(r.lo)} and ${pts(r.hi)}, ${r.n} questions`)), s("text", { class: "i b", x: W, y: y + 4, "text-anchor": "end" }, pts(r.mean))]; }));
    });
  }
  const OSTATE = { requested: "Waiting", active: "Active", declined: "Declined", revoked: "Revoked" };
  function overrides(el, res, live, trying) {
    const mine = WS.st.overrides.filter(o => o.candidate === ui.candidate).slice().reverse(), hard = res.checks.some(c => c.status === "fail" && !c.overridable), again = res.verdict !== "ready" && !live && !mine.some(o => o.status === "requested");
    const label = o => o.status === "active" ? (o.until <= clock() ? ["", "Ran out"] : o === live ? ["good", `Until ${when(o.until)} UTC`] : ["warn", "No longer covers this result"]) : [{ requested: "warn", declined: "bad", revoked: "bad" }[o.status], OSTATE[o.status]];
    fill(el, h("div", null, chip("shield-check", "Override")),
      mine.map(o => h("div.ask-for", null, h("div.row", null, h("span.avatar", { "aria-hidden": "true" }, initials(o.by)), h("div", { css: { flex: 1, "min-width": 0 } }, h("strong", null, name(o.by)), h("span.sub", null, `${plural(o.days, "day")}, ${list(o.blockers.map(b => CHECK[b].toLowerCase()))}`)), badge(...label(o))), h("p.bubble", null, o.reason), o.approved_by ? h("p.sub", null, `Approved by ${name(o.approved_by)}`) : null,
        o.status === "requested" || (o.status === "active" && o.until > clock()) ? h("div.row", null, o.status === "requested" && btn("check", `Approve for ${plural(o.days, "day")}`, { disabled: !may("override.approve") || o.by === me, title: o.by === me ? "Someone else has to approve it" : may("override.approve") ? null : "Only the AI lead can approve", onclick: () => act("override.approve", { id: o.id }, "Override approved").then(render) }, "primary"), may("override.revoke") && btn(null, o.status === "requested" ? "Decline" : "Revoke", { onclick: () => act("override.revoke", { id: o.id }, o.status === "requested" ? "Request declined" : "Override revoked").then(render) })) : null)),
      !again || trying ? (mine.length ? null : h("p.muted", null, trying ? "Save or reset the limits first." : "Not needed.")) : hard ? h("p.muted", null, "A guardrail failure can't be overridden.") : ui.baseline !== B.variants[0].id ? h("p.muted", null, "Compare with the live variant to ask for one.")
        : !ui.asking ? h("div", null, btn("plus", "Request override", { disabled: !may("override.request"), title: may("override.request") ? null : "An engineer or the AI lead can ask", onclick: () => { ui.asking = true; render(); $("o-reason")?.focus(); } }))
          : h("form.stack.tight", { onsubmit: async e => { e.preventDefault(); if (await act("override.request", { candidate: ui.candidate, reason: $("o-reason").value, days: +$("o-days").value }, "Override requested")) { ui.asking = false; render(); } } }, h("label.lab", null, "Why it should ship anyway", h("textarea.in", { id: "o-reason", rows: 3, maxlength: 300, required: true })), h("label.lab", null, "Days", h("input.in", { id: "o-days", type: "number", min: 1, max: 14, value: 3, required: true })), h("div.row", null, h("button.btn.primary", null, "Request"), btn(null, "Cancel", { type: "button", onclick: () => { ui.asking = false; render(); } }))));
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
    if (ui.group !== "loose" && !gs.some(g => g.id === ui.group)) { ui.group = gs[0]?.id ?? "loose"; ui.form = null; }
    root.className = `prod${ui.groupOpen ? " open" : ""}`;
    const pick = id => { ui.group = id; ui.checked.clear(); ui.form = null; ui.groupOpen = true; if (args.length && args[0] !== id) go("production", id); else render(); if (phone()) window.scrollTo(0, 0); };
    const item = (id, n, title, sub, st) => h("li", null, h("button", { id: `g-${id}`, "aria-current": String(ui.group === id), onclick: () => pick(id) }, h("span.n", null, n), h("span", { css: { "min-width": 0 } }, h("b", null, title), h("span.sub", null, sub), st && badge({ "In review": "warn", "Eval case": "good", Returned: "bad" }[st], st))));
    const g = gs.find(x => x.id === ui.group);
    fill(root, heading("Production", `${plural(B.production.length, "wrong answer")} in ${failureDays().n} days`), h("section.card.timecard", null, h("div.card-head", null, chip("activity", "By day"), h("div.legend.end", null, h("span", null, h("span.dot"), g ? "This group" : "Not grouped"), h("span", null, h("span.dot", { css: { background: "#cdd8e6" } }), "All"), h("span", null, h("span.dot", { css: { background: "#0d9488" } }), "Deploy"), h("span", null, h("span.dot", { css: { background: "#dd9a2f" } }), "Help center"))), timeline(g, loose)),
      h("div.grid.g-list", null, h("section.card.flush.glistcard", null, h("ul.glist", { "aria-label": "Failure groups" }, gs.map(x => item(x.id, x.rows.length, x.title, x.cause.started ? `Since: ${x.cause.started.event.what}` : FOUND[x.found], x.state)), loose.length ? item("loose", loose.length, "Not grouped", "One-off failures", "") : null)),
        h("div.stack", { id: "group" }, h("div.back", null, btn("arrow-left", "Failures", { onclick: () => { ui.groupOpen = false; if (args.length) go("production"); else render(); } }, "small")), g ? groupDetail(g, gs) : members(loose, gs, "loose"))));
  }
  function timeline(g, loose) {
    const days = failureDays(), rows = g ? g.rows : loose, mine = Array(days.n).fill(0), H = 190, base = 158, top = Math.max(...days.all); for (const r of rows) mine[Math.floor((r.at - days.d0) / 86400)]++;
    const y = v => base - 100 * v / top, hit = e => g && [g.cause.started, g.cause.stopped].some(c => c && c.event.at === e.at), bw = w => w / days.n;
    return drawing(w => {
      const b = bw(w), bar = Math.min(64, b * .56), x = t => (t - days.d0) / 86400 * b, col = (i, v, f) => v ? s("rect", { x: i * b + (b - bar) / 2, width: bar, y: y(v), height: base - y(v), rx: 8, fill: f }) : null, marked = B.events.filter(hit);
      return s("svg", { viewBox: `0 0 ${w} ${H}`, height: H, role: "img", "aria-label": `Wrong answers by day: ${days.all.map((n, i) => `${days.label(i)} ${n}, ${mine[i]} here`).join("; ")}` }, s("line", { x1: 0, x2: w, y1: base, y2: base, stroke: "var(--line)" }),
        days.all.map((n, i) => [col(i, n, "#d8e1ec"), col(i, mine[i], "url(#g-a)"), s("text", { x: i * b + b / 2, y: base + 20, "text-anchor": "middle" }, days.label(i))]),
        B.events.map(e => { const on = hit(e), c = e.kind === "deploy" ? "#0d9488" : "#dd9a2f", k = marked.indexOf(e), X = x(e.at), right = X > w * .55; return [s("line", { x1: X, x2: X, y1: on ? 14 + k * 18 : 40, y2: base, stroke: c, "stroke-width": on ? 2 : 1.5, "stroke-dasharray": on ? null : "3 4" }), s("circle", { cx: X, cy: on ? 14 + k * 18 : 40, r: on ? 6 : 4, fill: c, stroke: "#fff", "stroke-width": 2 }, s("title", null, `${e.what}, ${when(e.at)}`)), on && w > 520 ? s("text", { class: "i b", x: X + (right ? -12 : 12), y: 18 + k * 18, "text-anchor": right ? "end" : "start" }, e.what) : null]; }));
    }, w => days.all.map((n, i) => ({ x: (i + .5) * bw(w), y: y(n) + 6, text: `${days.label(i)}: ${mine[i]} of ${n}` })));
  }
  function groupDetail(g, gs) {
    const c = g.cause, d = g.draft, canCase = may("case.draft") && !g.gone && (!d || d.status === "returned"), step = (ic, tone, label, text, sub) => h("div", null, h("span.tile", { class: tone }, icon(ic)), h("div", { css: { "min-width": 0 } }, h("span.sub", null, label), h("b", null, text), sub && h("span.sub", null, sub)));
    return [h("section.card.stack", { css: { gap: "18px" } }, h("div", null, h("div.row", { css: { "margin-bottom": "10px", gap: "6px" } }, badge(g.found === "grounding" || g.found === "pii" ? "bad" : "warn", FOUND[g.found]), g.state && badge({ "In review": "warn", "Eval case": "good", Returned: "bad" }[g.state], g.state), g.gone && badge("", `${cap(g.gone.reason)}, ${name(g.gone.by)}`)), h("h2.ask", null, g.title)),
      h("div.path", null, step("bug", "bad", "Failures", `${g.rows.length}`, `${when(g.rows[0].at)} to ${when(g.rows[g.rows.length - 1].at)}`), c.started && step(c.started.event.kind === "deploy" ? "rocket" : "book-open", "warn", "Started after", c.started.event.what, `${when(c.started.event.at)}, ${c.started.before} before, ${c.started.after} after`), c.stopped && step(c.stopped.event.kind === "deploy" ? "rocket" : "book-open", "good", "Stopped after", c.stopped.event.what, when(c.stopped.event.at))),
      ui.form || !actions(g, canCase) ? null : h("div.row", null, canCase && btn("flask-conical", d ? "Fix the case" : "Create eval case", { onclick: () => { ui.form = suggest(g); render(); $("c-question")?.focus(); } }, "primary"),
        may("group.dismiss") && !g.gone && d?.status !== "review" && h("select.in", { id: "dismiss", css: { width: "auto" }, "aria-label": "Dismiss this group", value: "", onchange: e => { const reason = e.target.value; act("group.dismiss", { id: g.id, reason }, "Group dismissed", ["group.reopen", { id: g.id }]).then(render); } }, h("option", { value: "" }, "Dismiss as…"), ["fixed", "not a failure", "will not fix"].map(r => h("option", { value: r }, cap(r)))),
        may("group.reopen") && g.gone && btn("rotate-ccw", "Reopen", { onclick: () => act("group.reopen", { id: g.id }, "Group reopened").then(render) }))),
      ui.form ? caseForm(g) : [d && caseCard(d), members(g.rows, gs, g.id)]];
  }
  const actions = (g, canCase) => canCase || (g.gone ? may("group.reopen") : may("group.dismiss") && g.draft?.status !== "review");
  function members(rows, gs, id) {
    const box = h("div.end"), draw = () => {
      const n = ui.checked.size, targets = gs.filter(x => x.id !== id && !x.gone);
      fill(box, may("group.move") && h("select.in", { id: "move", css: { "max-width": "220px" }, "aria-label": "Move the chosen failures", disabled: !n, value: "", onchange: e => {
        const ids = [...ui.checked], to = e.target.value, back = id === "loose" ? null : id;
        act("group.move", { ids, to: to === "loose" ? null : to }, `${plural(n, "failure")} moved`, rows.length > n || back === null ? ["group.move", { ids, to: back }] : null).then(ok => { if (ok) ui.checked.clear(); render(); });
      } }, h("option", { value: "" }, n ? `Move ${n} to…` : "Move to…"), h("option", { value: "new" }, "A new group"), id !== "loose" && h("option", { value: "loose" }, "Not grouped"), targets.map(t => h("option", { value: t.id }, t.title.slice(0, 60)))));
    };
    draw();
    return card("message-square-text", id === "loose" ? "Not grouped" : "Answers", box, h("ul", null, rows.slice().reverse().slice(0, ui.long === id ? rows.length : 8).map(r => h("li.msg", null, may("group.move") && h("input", { type: "checkbox", id: `m-${r.id}`, "aria-label": `Choose: ${r.question}`, checked: ui.checked.has(r.id), onchange: e => { ui.checked[e.target.checked ? "add" : "delete"](r.id); draw(); } }), h("div.grow", null, h("b", null, r.question), h("p.bubble", null, answerOf(r)), h("span.sub", null, when(r.at)))))), rows.length > 8 && ui.long !== id ? h("div", { css: { padding: "14px 24px" } }, btn("arrow-down", `All ${rows.length}`, { onclick: () => { ui.long = id; render(); } }, "small")) : null);
  }
  function caseCard(d) {
    const c = d.case, mine = d.by === me;
    return h("section.card", null, h("div.card-head", null, chip("flask-conical", { review: "Eval case waiting for review", accepted: "In the eval set", returned: "Returned" }[d.status])),
      h("dl.facts", null, h("dt", null, "Asks"), h("dd", null, h("b", null, c.question)), h("dt", null, "Right answer"), h("dd", null, d.reference), c.must_include.length ? [h("dt", null, "Must say"), h("dd", null, c.must_include.join(", "))] : null, c.must_not_include.length ? [h("dt", null, "Must not say"), h("dd", null, c.must_not_include.join(", "))] : null, h("dt", null, "Written by"), h("dd", null, name(d.by)), d.note ? [h("dt", null, "Note"), h("dd", null, d.note)] : null),
      d.status === "review" && may("case.return") ? h("div.row", { css: { "margin-top": "18px" } }, may("case.accept") && btn("check", "Add to eval set", { disabled: mine, title: mine ? "Someone else has to review it" : null, onclick: () => act("case.accept", { id: d.id }, "Added to the eval set").then(render) }, "primary"), h("input.in", { type: "text", id: "note", css: { flex: 1, "min-width": "140px" }, placeholder: "Note", "aria-label": "Note for the author", maxlength: 300 }), btn(null, "Return", { onclick: () => act("case.return", { id: d.id, note: $("note").value }, "Case returned").then(render) })) : null);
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
    const f = ui.form, tests = h("ul.tests"), send = h("button.btn.primary", null, "Send for review"), split = t => t.split("\n").map(x => x.trim()).filter(Boolean);
    const value = () => ({ question: f.question, slice: f.slice, context_docs: f.docs, must_include: split(f.must_include), must_not_include: split(f.must_not_include), expect_escalate: f.expect_escalate, critical: f.critical, reference: f.reference });
    const check = () => {
      const res = Engine.checkDraft(B, value(), g.rows, WS.cases()), label = { reference: "The right answer passes", catches: "It catches these failures", new: "Nothing like it in the set" };
      fill(tests, res.map(r => h("li", { class: r.ok ? "ok" : "no" }, icon(r.ok ? "check" : "x"), h("span", null, h("span.sr", null, r.ok ? "Yes: " : "No: "), label[r.id], r.why.length ? h("span.muted", null, `, ${r.why.join(", ")}`) : ""))));
      send.disabled = !res.every(r => r.ok) || !f.question.trim() || !f.reference.trim() || !f.docs.length;
    };
    const text = (k, label, rows, wide) => h("label.lab", { class: wide ? "wide" : "" }, label, h("textarea.in", { id: `c-${k}`, rows, value: f[k], oninput: e => { f[k] = e.target.value; check(); } }));
    const tick = (k, label) => h("label.tick", null, h("input", { type: "checkbox", id: `c-${k}`, checked: f[k], onchange: e => { f[k] = e.target.checked; check(); } }), label);
    const el = h("section.card", null, h("div.card-head", null, chip("flask-conical", "New eval case")), h("form.form", { onsubmit: async e => { e.preventDefault(); if (await act("case.draft", { group: g.id, ...value() }, "Sent for review")) { ui.form = null; render(); } } },
      text("question", "Question", 2, true), text("reference", "Right answer", 3, true), text("must_include", "Must say, one per line", 3), text("must_not_include", "Must not say, one per line", 3),
      h("label.lab", null, "Topic", h("select.in", { id: "c-slice", value: f.slice, onchange: e => { f.slice = e.target.value; } }, B.slices.map(t => h("option", { value: t }, cap(t))))),
      h("label.lab", null, "Source", h("select.in", { id: "c-doc", value: f.docs[0], onchange: e => { f.docs = [e.target.value]; check(); } }, Object.keys(B.kb).filter(d => !["account-notes", "forum-post"].includes(d)).map(d => h("option", { value: d }, cap(d))))),
      h("div.wide.row", { css: { gap: "6px 20px" } }, tick("expect_escalate", "A person should take over"), tick("critical", "Critical")), h("div.wide", null, tests), h("div.wide.row", null, send, btn(null, "Cancel", { type: "button", onclick: () => { ui.form = null; render(); } }))));
    check(); return el;
  }

  /* ---------- judge ---------- */
  function judge(root) {
    const st = WS.st, line = ui.line ?? st.threshold, cal = Engine.calibration(B, st.labels, line), saved = Engine.calibration(B, st.labels, st.threshold), row = cal.rows[line - 2], cell = (n, off) => h("b", { class: off ? "off" : "" }, n);
    const wrong = (a, b) => h("span.wrong", null, h("span.num", null, `${a} of ${b}`), meter(b ? a / b : 0, "bad"));
    fill(root, heading("Judge", null, badge(saved.trusted ? "good" : "warn", saved.trusted ? "Counts in the gate" : "Not counted in the gate", saved.trusted ? "check" : "circle-alert")),
      h("div.grid.g2", { css: { "align-items": "start" } }, h("div.stack", null, h("section.card.stack", { css: { gap: "16px" }, "aria-label": "Label answers" }, labelCard()),
        h("section.card", null, h("div.card-head", null, chip("chart-spline", "True pass rate")), corrected(cal))),
        h("div.stack", null, h("section.card.stack", { css: { gap: "18px" } }, h("div.card-head", { css: { margin: 0 } }, chip("user-round", "Agreement with people"), h("div.seg.end", { role: "group", "aria-label": "Pass from score" }, [2, 3, 4, 5].map(t => h("button", { id: `t-${t}`, "aria-pressed": String(t === line), onclick: () => { ui.line = t; render(); } }, t < 5 ? `${t}+` : "5")))),
          h("div.row", { css: { gap: "24px", "justify-content": "space-around" } }, [["Judge", row, "b"], ["Two people", cal.people, "a"]].map(([n, k, tone]) => h("div.row", { css: { gap: "14px" } }, dial(92, h("span", { css: { "font-size": "22px" } }, k.kappa.toFixed(2)), { share: Math.max(0, k.kappa), tone, label: `${n}: agreement ${k.kappa.toFixed(2)} of 1` }), h("div", null, h("strong", null, n), h("span.sub.num", null, `${k.lo.toFixed(2)} to ${k.hi.toFixed(2)}`))))),
          h("div.matrix", null, h("span"), h("span.c", null, "Person: pass"), h("span.c", null, "Person: fail"), h("span", null, "Judge: pass"), cell(row.tp), cell(row.fp, true), h("span", null, "Judge: fail"), cell(row.fn, true), cell(row.tn)),
          line !== st.threshold ? h("div", null, btn("check", "Use this pass line", { disabled: !may("threshold.set"), title: may("threshold.set") ? null : "Only the AI lead can move the pass line", onclick: () => { const old = st.threshold; act("threshold.set", { value: line }, `Answers pass from ${line}`, ["threshold.set", { value: old }]).then(() => { ui.line = null; render(); }); } }, "primary")) : saved.trusted ? null : h("p.muted.sm", null, `Counts when the low end of agreement passes 0.6, now ${row.lo.toFixed(2)}, and people failed at least 15 answers, now ${row.fp + row.tn}.`)),
          card("circle-alert", "Where the judge is wrong", null, h("div.scroll", null, h("table", null, h("thead", null, h("tr", null, h("th", { scope: "col" }, "Answers"), h("th", { scope: "col" }, "Let through"), h("th", { scope: "col" }, "Too strict"))), h("tbody", null, cal.groups.map(g => h("tr", null, h("th", { scope: "row" }, g.by === "model" ? `${g.name} model` : cap(g.name), h("span.sub", null, plural(g.n, "label"))), h("td", null, wrong(g.fp, g.fp + g.tn)), h("td", null, wrong(g.fn, g.tp + g.fn)))))))))));
  }
  function corrected(cal) {
    return h("ul", { css: { display: "grid", gap: "16px" } }, cal.corrected.map(c => {
      const none = c.corrected == null;
      return h("li", { css: { display: "grid", gap: "6px" } }, h("div.row", null, h("strong", null, vname(c.variant)), h("span.end.num", null, none ? h("span.muted", null, "Too few labels") : [h("b", null, pct(c.corrected)), h("span.muted.sm", null, `  judge says ${pct(c.judge)}`)])),
        drawing(w => { const x = v => 6 + v * (w - 12); return s("svg", { viewBox: `0 0 ${w} 18`, height: 18, role: "img", "aria-label": none ? "Too few labels" : `Between ${pct(c.lo)} and ${pct(c.hi)}` }, s("line", { x1: 4, x2: w - 4, y1: 9, y2: 9, stroke: "var(--track)", "stroke-width": 8, "stroke-linecap": "round" }), none ? null : [s("line", { x1: x(c.lo), x2: x(c.hi), y1: 9, y2: 9, stroke: "#5cc7b8", "stroke-width": 8, "stroke-linecap": "round" }), s("circle", { cx: x(c.corrected), cy: 9, r: 7, fill: "#0f766e", stroke: "#fff", "stroke-width": 2 })], s("circle", { cx: x(c.judge), cy: 9, r: 5, fill: "#fff", stroke: "#1e3a8a", "stroke-width": 2.5 }, s("title", null, `Judge ${pct(c.judge)}`))); }));
    }));
  }
  function labelCard() {
    const queue = Engine.labelQueue(B, WS.st.labels, me, 600).filter(q => !ui.skipped.includes(`${q.variant}|${q.case}`)), mine = WS.st.labels.filter(x => x.by === me).length, can = may("label.set"), r = ui.reveal; ui.keys = null;
    const head = h("div.row", null, chip("thumbs-up", "Label next"), h("span.muted.sm.end", { id: "labelled" }, can ? `${mine} by you, ${queue.length} left` : "Support and the AI lead label answers"));
    const said = r && h("div.tests", { role: "status" }, h("div.row", null, icon((r.j.score >= WS.st.threshold) === (r.v === "pass") ? "check" : "x"), h("p", { css: { flex: 1 } }, h("b", null, `You said ${r.v}. The judge gave ${r.j.score}`, (r.j.score >= WS.st.threshold) === (r.v === "pass") ? " and agrees." : " and disagrees.")), h("button.link", { onclick: () => act("label.clear", { variant: r.q.variant, case: r.q.case }, "Label removed").then(() => { ui.reveal = null; render(); }) }, "Undo")), h("p.muted", null, r.j.reason));
    if (!queue.length) return [head, said, empty(ui.skipped.length ? "Only skipped answers are left" : "Nothing left to label", ui.skipped.length ? btn("rotate-ccw", "Show them again", { onclick: () => { ui.skipped = []; render(); } }) : null)];
    const q = queue[0], c = B.cases.find(x => x.id === q.case), raw = B.outputs[q.case][B.runs[q.variant][q.case].o[0]].text, p = Engine.parse(raw); let busy = false;
    const label = async v => { if (busy) return; busy = true; const j = B.judge.find(x => x.variant === q.variant && x.case === q.case); if (await act("label.set", { variant: q.variant, case: q.case, label: v })) { ui.reveal = { q, v, j }; render(); } busy = false; };
    ui.keys = can ? { p: () => label("pass"), f: () => label("fail"), s: () => { ui.skipped.push(`${q.variant}|${q.case}`); ui.reveal = null; render(); } } : null;
    return [head, h("div", null, h("div.row", { css: { "margin-bottom": "8px" } }, badge(q.disputed ? "warn" : "accent", q.disputed ? "People disagree" : cap(c.slice))), h("p.ask", { id: "asked" }, c.question)),
      h("div.answer", { id: "said", class: p ? "" : "raw" }, p ? p.answer : raw), p && h("div.row", { css: { gap: "6px" } }, badge("", p.citations.length ? `Cites ${p.citations.join(", ")}` : "Cites nothing"), badge("", p.escalate ? "Hands off" : "Does not hand off")),
      h("div.vote", null, h("button.btn.yes", { id: "b-pass", disabled: !can, onclick: () => label("pass") }, icon("thumbs-up"), "Pass", h("kbd.hide-s", null, "P")), h("button.btn.no", { id: "b-fail", disabled: !can, onclick: () => label("fail") }, icon("thumbs-down"), "Fail", h("kbd.hide-s", null, "F")), h("button.btn", { id: "b-skip", disabled: !can, onclick: () => ui.keys.s() }, "Skip", h("kbd.hide-s", null, "S"))),
      said, h("details", null, h("summary", null, "Source"), h("div.doc", null, c.context_docs.map(d => B.kb[d].split("\n").slice(1).filter(Boolean).map(l => h("p", null, l)))))];
  }
  document.addEventListener("keydown", e => {
    if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    const [v] = here();
    if (v === "judge" && ui.keys?.[e.key.toLowerCase()]) { e.preventDefault(); ui.keys[e.key.toLowerCase()](); }
    if (v === "compare" && e.key === "/") { e.preventDefault(); $("search")?.focus(); }
  });

  /* ---------- routing ---------- */
  function routing(root) {
    const live = B.variants[0].id, out = h("section.card.hero", { css: { "align-items": "stretch" } }), table = h("div"), chart = h("div"), notes = h("div"), cost = h("section.card", { id: "cost" });
    const draw = () => {
      ribbon(cost, draw);
      const r = Engine.routing(B, ui.mix, ui.floor, ui.p95), manual = !!ui.map, map = ui.map || r.best?.map;
      const now = Engine.splitStats(B, ui.mix, Object.fromEntries(B.slices.map(t => [t, live]))), cur = map && Engine.splitStats(B, ui.mix, map), total = B.slices.reduce((t, x) => t + ui.mix[x], 0) || 1;
      const pcs = Object.fromEntries(r.safe.map(v => [v, Engine.perCase(B, v)])), cell = (v, t) => { const xs = B.cases.filter(c => c.slice === t).map(c => pcs[v][c.id]).filter(Boolean); return { pass: xs.reduce((a, x) => a + x.pass / x.n, 0) / xs.length, cost: xs.reduce((a, x) => a + x.cost, 0) / xs.length }; };
      const saved = map && Object.entries(WS.st.routes).find(([, m]) => B.slices.every(t => m[t] === map[t])), left = B.variants.filter(v => !r.safe.includes(v.id));
      fill(out, cur ? h("div.verdict", null, h("div.say", null, h("span.badge", null, icon("route"), manual ? "Your split" : "Cheapest split"), h("p.big", null, cash(cur.cost * stakes().volume), h("small", null, `a month, today ${cash(now.cost * stakes().volume)}`)),
          h("div.row", null, saved ? [h("button.btn", { onclick: () => { ui.candidate = saved[0]; ui.baseline = live; go("gate", saved[0]); } }, `Check ${routeName(saved[0])} in the gate`, icon("arrow-right")), may("route.delete") && h("button.btn.ghost", { onclick: () => act("route.delete", { id: saved[0] }, "Route deleted", ["route.save", { map }]).then(render) }, icon("trash-2"), "Delete")]
            : h("button.btn", { disabled: !may("route.save") || new Set(Object.values(map)).size < 2, title: may("route.save") ? null : "An engineer or the AI lead can save routes", onclick: () => act("route.save", { map }, "Route saved").then(render) }, icon("plus"), "Save route"), manual && h("button.btn.ghost", { onclick: () => { ui.map = null; draw(); } }, icon("rotate-ccw"), "Back to the cheapest"))),
        h("div.trio", null, h("div", null, h("b", null, pct(cur.pass, 1)), h("span", null, cur.pass < ui.floor - 1e-9 ? "Pass rate, too low" : "Pass rate")), manual ? null : h("div", { title: "The split is chosen on half of the questions and scored on the other half" }, h("b", null, pct(r.held_out, 1)), h("span", null, "On unseen questions")), h("div", null, h("b", null, ms(cur.p95)), h("span", null, cur.p95 > ui.p95 ? "Slowest 5%, too slow" : "Slowest 5%"))))
        : h("div.verdict", null, h("div.say", null, h("span.badge", null, icon("route"), "Routing"), h("p.big", { css: { "font-size": "26px" } }, "No split keeps these limits"), h("button.btn", { onclick: () => { ui.floor = .97; ui.p95 = 2600; ui.mix = { ...B.traffic }; render(); } }, icon("rotate-ccw"), "Reset limits"))));
      fill(chart, frontier(r, cur, now));
      fill(table, h("div.scroll", null, h("table.route", null, h("thead", null, h("tr", null, h("th", { scope: "col" }, "Topic"), h("th", { scope: "col" }, "Traffic"), r.safe.map(v => h("th", { scope: "col" }, vname(v))))),
        h("tbody", null, B.slices.map(t => h("tr", null, h("th", { scope: "row" }, cap(t)), h("td", null, h("span.pickcell", null, h("input.in.mixin", { id: `mix-${t}`, type: "number", min: 0, max: 100, "aria-label": `Traffic on ${t}`, value: ui.mix[t], onchange: e => { ui.mix[t] = Math.min(100, Math.max(0, Math.round(+e.target.value || 0))); const id = e.target.id; draw(); $(id)?.focus(); } }), h("span.muted.sm.hide-s", null, pct(ui.mix[t] / total)))),
          r.safe.map(v => { const x = cell(v, t); return h("td", { class: map?.[t] === v ? "on" : "" }, h("label.pickcell", null, h("input", { type: "radio", id: `r-${t}-${v}`, name: `r-${t}`, checked: map?.[t] === v, onchange: e => { ui.map = { ...(map || Object.fromEntries(B.slices.map(z => [z, live]))), [t]: v }; const id = e.target.id; draw(); $(id)?.focus(); } }), h("span", null, h("b", null, pct(x.pass)), h("span.sub", null, `${usd(x.cost * 1000)}/1k`)))); })))))));
      fill(notes, left.length ? h("div.row", { css: { gap: "8px", padding: "14px 24px", "border-top": "1px solid var(--line)" } }, h("span.muted.sm", null, "Left out, attacks get through"), left.map(v => badge("bad", vname(v.id)))) : null);
    };
    const slider = (id, label, min, max, step, get, set, f) => { const b = h("b", null, f(get())); return h("label.limit", null, label, b, h("input", { id, type: "range", min, max, step, value: get(), oninput: e => { set(+e.target.value); ui.map = null; b.textContent = f(get()); draw(); } })); };
    fill(root, heading("Routing", null), h("div.grid.g-side", null, h("div.stack", null, out, h("section.card.flush", null, h("div.card-head", null, chip("layers", "Topics")), table, notes), cost),
      h("div.stack", null, h("section.card.stack", { css: { gap: "16px" } }, h("div", null, chip("sliders-horizontal", "Keep")), slider("k-floor", "Pass rate at least", .85, 1, .005, () => ui.floor, v => { ui.floor = v; }, v => pct(v, 1)), slider("k-p95", "Slowest 5% under", 800, 3000, 50, () => ui.p95, v => { ui.p95 = v; }, ms),
        ), h("section.card", null, h("div.card-head", null, chip("coins", "Cost and pass rate")), chart))));
    draw();
    if (here()[1][0] === "cost" && !ui.shown) { ui.shown = true; requestAnimationFrame(() => cost.scrollIntoView({ block: "center" })); }
  }
  /* which split is cheapest all in, for every price of a wrong answer */
  const HUES = ["#1e3a8a", "#6d8fe0", "#b7791f", "#7c5cc4", "#14b8a6"];
  function ribbon(el, redraw) {
    const steps = Engine.cheapest(B, ui.mix, ui.p95), k = stakes(), saved = WS.st.stakes, dirty = k.volume !== saved.volume || k.wrong_cost !== saved.wrong_cost, now = Engine.pickStep(steps, k.wrong_cost), focus = document.activeElement?.id;
    const total = B.slices.reduce((t, x) => t + ui.mix[x], 0) || 1, hue = v => HUES[B.variants.findIndex(x => x.id === v) % HUES.length], used = [...new Set(steps.flatMap(x => Object.values(x.map)))];
    const LO = .001, HI = 100, at = p => Math.log(Math.min(HI, Math.max(LO, p)) / LO) / Math.log(HI / LO), set = (key, v) => { ui.stakes = { ...k, [key]: v }; redraw(); };
    const strip = x => h("span.strip", { role: "img", "aria-label": B.slices.map(t => `${cap(t)}: ${vname(x.map[t])}`).join(", ") }, B.slices.filter(t => ui.mix[t] > 0).map(t => h("i", { title: `${cap(t)}: ${vname(x.map[t])}`, css: { "flex-grow": ui.mix[t] / total, background: hue(x.map[t]) } })));
    const range = (x, i) => !i ? (steps[1] ? `Up to ${price(steps[1].from)}` : "Any price") : steps[i + 1] ? `${price(x.from)} to ${price(steps[i + 1].from)}` : `From ${price(x.from)}`;
    fill(el, h("div.card-head", null, chip("coins", "What a wrong answer costs"), h("div.legend.end", null, used.map(v => h("span", null, h("span.dot", { css: { background: hue(v) } }), vname(v))))),
      h("div.stakes", null, h("label.lab", null, "A wrong answer costs, $", h("input.in", { id: "wrong-cost", type: "number", min: 0, max: 10000, step: "any", value: k.wrong_cost, onchange: e => set("wrong_cost", Math.max(0, Math.min(10000, +e.target.value || 0))) })), h("label.lab", null, "Answers a month", h("input.in", { id: "volume", type: "number", min: 1, max: 1e8, step: 1, value: k.volume, onchange: e => set("volume", Math.max(1, Math.min(1e8, Math.round(+e.target.value || 1)))) })),
        dirty ? h("div.row", null, btn(null, "Save", { id: "stakes-save", disabled: !may("stakes.set"), title: may("stakes.set") ? null : "Only the AI lead can set the price", onclick: () => act("stakes.set", { ...k }, "Price saved").then(ok => { if (ok) ui.stakes = null; render(); }) }, "primary"), btn("rotate-ccw", "Reset", { onclick: () => { ui.stakes = null; render(); } })) : null),
      !steps.length ? h("p.muted", null, "No split is fast enough.") : [h("div.ribbon", null, steps.map((x, i) => h("button", { "aria-label": `${range(x, i)} a wrong answer`, "aria-pressed": String(x === now), title: range(x, i), css: { left: `${at(x.from) * 100}%`, width: `${((steps[i + 1] ? at(steps[i + 1].from) : 1) - at(x.from)) * 100}%` }, onclick: () => set("wrong_cost", +(i === steps.length - 1 ? Math.max(x.from * 1.2, 1) : i ? Math.sqrt(x.from * steps[i + 1].from) : steps[1].from / 2).toPrecision(2)) }, strip(x))), h("span.pin", { "aria-hidden": "true", css: { left: `${at(k.wrong_cost) * 100}%` } }, h("b", null, price(k.wrong_cost)))),
        h("div.ribbon-axis", { "aria-hidden": "true" }, [.01, .1, 1, 10].map(p => h("span", { css: { left: `${at(p) * 100}%` } }, p < 1 ? usd(p) : `$${p}`))),
        h("div.scroll.steps", null, h("table", null, h("thead", null, h("tr", null, ["Cheapest when it costs", "Split by topic", "Pass rate", "Wrong a month", "Model", "All in"].map(x => h("th", { scope: "col" }, x)), h("th", null, h("span.sr", null, "Use")))), h("tbody", null, steps.map((x, i) => h("tr", { class: x === now ? "on" : "" }, h("th", { scope: "row" }, range(x, i)), h("td", null, strip(x)), h("td.num", null, pct(x.pass, 1)), h("td.num", null, whole(k.volume * (1 - x.pass))), h("td.num", null, cash(k.volume * x.cost)), h("td.num", null, h("b", null, cash(allIn(x, k)))),
          h("td", null, btn(null, "Use", { "aria-label": `Use the split for ${range(x, i)}`, onclick: () => { ui.map = { ...x.map }; redraw(); window.scrollTo({ top: 0 }); } }, "small")))))))]);
    if (focus && el.querySelector(`#${CSS.escape(focus)}`)) $(focus).focus({ preventScroll: true });
  }
  function frontier(r, cur, now) {
    const H = 240, L = 40, Bm = 40, all = r.frontier.concat(r.singles), maxC = Math.max(...all.map(p => p.cost), now.cost, cur?.cost || 0) * 1.12 || 1, lo = Math.min(...all.map(p => p.pass), cur?.pass ?? 1, ui.floor) - .01, y = p => 10 + (1 - p) / (1 - lo) * (H - Bm - 10);
    const step = 1 - lo > .3 ? .2 : 1 - lo > .12 ? .05 : .02, marks = []; for (let v = 1; v > lo; v -= step) marks.push(v); const dollars = []; for (let c = 0; c * .001 < maxC; c++) dollars.push(c);
    return drawing(W => {
      const x = c => L + c / maxC * (W - L - 8); let d = ""; r.frontier.forEach((p, i) => { d += i ? `H${x(p.cost)}V${y(p.pass)}` : `M${x(p.cost)} ${y(p.pass)}`; }); const end = r.frontier[r.frontier.length - 1];
      return s("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": "Cost per thousand answers against pass rate, with the best splits as a line" }, marks.map(v => [s("line", { x1: L, x2: W, y1: y(v), y2: y(v), stroke: "var(--line)" }), s("text", { x: L - 8, y: y(v) + 4, "text-anchor": "end" }, pct(v))]),
        end && s("path", { d: `${d}V${H - Bm}H${x(r.frontier[0].cost)}Z`, fill: "url(#g-fade-b)" }), s("line", { x1: L, x2: W, y1: y(ui.floor), y2: y(ui.floor), stroke: "#d1365a", "stroke-width": 1.5, "stroke-dasharray": "4 4" }), end && s("path", { d, fill: "none", stroke: "#0d9488", "stroke-width": 2.5, "stroke-linejoin": "round" }),
        r.singles.map(p => { const right = x(p.cost) > W / 2; return [s("circle", { cx: x(p.cost), cy: y(p.pass), r: 5, fill: "#fff", stroke: "#1e3a8a", "stroke-width": 2.5 }, s("title", null, `${vname(p.variant)}: ${pct(p.pass, 1)}, ${usd(p.cost * 1000)} per 1,000`)), s("text", { class: "i", x: x(p.cost) + (right ? 4 : 10), y: y(p.pass) + 20, "text-anchor": right ? "end" : "start" }, vname(p.variant))]; }),
        cur && s("circle", { cx: x(cur.cost), cy: y(cur.pass), r: 8, fill: "url(#g-b)", stroke: "#fff", "stroke-width": 2.5 }, s("title", null, "This split")), dollars.map(c => s("text", { x: x(c / 1000), y: H - 22, "text-anchor": c ? "middle" : "start" }, `$${c}`)), s("text", { x: W, y: H - 4, "text-anchor": "end" }, "per 1,000 answers"));
    });
  }

  /* ---------- settings ---------- */
  const ACTION = { "policy.set": "changed the limits", "override.request": "asked for an override", "override.approve": "approved an override", "override.revoke": "closed an override", "label.set": "labelled an answer", "label.clear": "removed a label", "threshold.set": "moved the judge's pass line", "group.dismiss": "dismissed a failure group", "group.reopen": "reopened a failure group", "group.move": "moved failures", "case.draft": "wrote an eval case", "case.accept": "added an eval case", "case.return": "returned an eval case", "route.save": "saved a route", "route.delete": "deleted a route", "stakes.set": "set the price of a wrong answer", refused: "was refused",
    "pr.opened": "opened a pull request", "gate.passed": "passed a pull request", "gate.failed": "blocked a pull request", "baseline.accepted": "accepted a baseline", deployed: "deployed", "kb.published": "published a help article", "candidate.created": "found a failing answer", "candidate.confirmed": "wrote the expected answer", "case.updated": "updated an eval case", "alert.opened": "opened an alert", "alert.closed": "closed an alert", "setting.changed": "changed a setting", "job.dead": "gave up on a job", "job.retry": "retried a job", "job.drop": "dropped a job" };
  const CAN = { "policy.set": "Change the limits", "override.request": "Ask for an override", "override.approve": "Approve an override", "override.revoke": "Close an override", "label.set": "Label answers", "label.clear": "Remove their labels", "threshold.set": "Move the judge's pass line", "group.dismiss": "Dismiss a failure group", "group.reopen": "Reopen a failure group", "group.move": "Move failures", "case.draft": "Write an eval case", "case.accept": "Add an eval case", "case.return": "Return an eval case", "route.save": "Save a route", "route.delete": "Delete a route", "stakes.set": "Set the price of a wrong answer" };
  function settings(root) {
    const S = D.service, tabs = { activity: ["Activity", "history"], monitoring: ["Monitoring", "activity"], jobs: ["Jobs", "briefcase"], access: ["Access", "key-round"], integrations: ["Integrations", "plug"] };
    if (D.live && ui.fresh !== location.hash + me) { ui.fresh = location.hash + me; api("GET", "/api/workspace").then(p => { D.service = p.service; WS.log = p.activity.slice().reverse(); if (here()[0] === "settings") render(); }).catch(() => 0); }
    const table = (heads, rows) => h("div.scroll", null, h("table", null, h("thead", null, h("tr", null, heads.map(x => h("th", { scope: "col" }, x)))), h("tbody", null, rows.length ? rows.map(r => h("tr", null, r.map((c, i) => i ? h("td", null, c) : h("th", { scope: "row" }, c)))) : h("tr", null, h("td", { colspan: heads.length }, h("span.muted", null, "Nothing yet"))))));
    const note = e => { const d = e.detail || {}, only = /allowed: (.+)$/.exec(d.why || ""); if (only) return `Only ${only[1]} can`; const why = d.why || d.summary || d.reason; return why ? plain(why) : d.from !== undefined && d.to !== undefined && !Array.isArray(d.to) ? `${d.from} to ${d.to}` : ""; };
    const SVC = { github: "GitHub", gate: "Gate", monitor: "Monitor", system: "System" }, ROLES = ["AI lead", "Engineer", "Support lead", "Admin"], JOB = { "gate.run": "Gate run", "prod.sample": "Daily check", notify: "Message" }, JT = { done: "good", dead: "bad", retry: "warn", running: "accent" };
    const views = {
      activity: () => [card("history", "Activity", h("div.end", null, S.chain.ok ? badge("good", "Log chain intact", "check") : badge("bad", `Log chain broken at entry ${S.chain.broken_at}`, "x")), h("ul.list", null, WS.log.slice().reverse().slice(0, 120).map(e => h("li", null, h("span.avatar", { "aria-hidden": "true", class: "hide-s" }, D.users[e.actor] ? initials(e.actor) : icon(e.actor === "github" ? "rocket" : "settings")), h("div.grow", null, h("span", null, h("strong", null, D.users[e.actor] ? name(e.actor) : SVC[e.actor] || cap(e.actor)), " ", ACTION[e.action] || e.action, " ", h("span.code.muted", null, e.target)), note(e) ? h("span.sub", null, note(e)) : null), e.action === "refused" && h("span.hide-s", null, badge("bad", "Refused")), h("time.sub.num", null, when(e.at))))))],
      monitoring: () => [card("activity", "Production answers checked", null, table(["Day", "Checked", "Right figures", "Right format", "Failures"], S.samples.slice().reverse().map(x => [date(Date.parse(x.day) / 1000), x.n, badge(x.grounding < S.alert_below ? "bad" : "good", pct(x.grounding, 1)), badge(x.format < 1 ? "warn" : "good", pct(x.format, 1)), x.failures]))), S.alerts.length ? card("circle-alert", "Alerts", null, table(["Opened", "Right figures", "After", "Closed"], S.alerts.map(a => [date(Date.parse(a.opened) / 1000), badge("bad", pct(a.grounding, 1)), a.cause ? a.cause.summary : "", a.closed ? badge("good", date(Date.parse(a.closed) / 1000), "check") : badge("bad", "Open")]))) : null, S.updated_cases.length ? card("flask-conical", "Eval cases updated", null, table(["Question", "Now expects", "Now forbids"], S.updated_cases.map(u => [u.case, u.to.join(", "), u.now_forbidden.join(", ")]))) : null],
      jobs: () => card("briefcase", "Jobs", null, table(["Job", "Status", "Attempts", "Created", "Error"], S.jobs.map(j => [[JOB[j.kind] || j.kind, h("span.sub", null, `No. ${j.id}`)], badge(JT[j.status], cap(j.status)), j.attempts, when(j.created_at), j.last_error || ""]))),
      access: () => card("key-round", "Who can do what", null, table(["Action", ...ROLES], Object.entries(Engine.PERMISSIONS).map(([k, rs]) => [CAN[k], ...ROLES.map(r => rs.includes(r) ? h("span.badge.good", { "aria-label": "Yes" }, icon("check")) : h("span.muted", { "aria-label": "No" }, "–"))]))),
      integrations: () => h("div.vcards", { css: { "grid-template-columns": "repeat(auto-fit,minmax(260px,1fr))" } }, S.integrations.map(i => h("section.card", null, h("div.row", null, h("span.tile", null, icon("plug")), h("strong", null, i.name), badge(i.mode === "live" ? "good" : "", cap(i.mode)), null), h("div", { css: { "margin-top": "14px", display: "grid", gap: "4px" } }, i.env.map(x => h("span.code.muted", null, x)))))),
    };
    if (!tabs[ui.tab]) ui.tab = "activity";
    const keysOf = Object.keys(tabs), move = e => { const n = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (!n) return; ui.tab = keysOf[(keysOf.indexOf(ui.tab) + n + keysOf.length) % keysOf.length]; render(); $(`tab-${ui.tab}`).focus(); };
    fill(root, heading("Settings", null, h("div.seg", { role: "tablist", "aria-label": "Settings", onkeydown: move }, Object.entries(tabs).map(([k, [label]]) => h("button", { id: `tab-${k}`, role: "tab", tabindex: ui.tab === k ? "0" : "-1", "aria-selected": String(ui.tab === k), onclick: () => { ui.tab = k; render(); } }, label)))), h("div.stack", { role: "tabpanel", "aria-labelledby": `tab-${ui.tab}` }, views[ui.tab]()));
  }

  /* ---------- start ---------- */
  function signIn(message) {
    $("bar").replaceChildren(); $("foot").replaceChildren(); me = null; $("main").className = ""; $("main").dataset.view = "";
    fill($("main"), h("form.card.signin", { onsubmit: async e => { e.preventDefault(); try { await api("POST", "/api/session", { token: $("token").value }); start(); } catch (x) { fill($("why"), x.status ? x.message : "Can't reach the server."); } } }, h("span.mark", { css: { width: "48px", height: "48px", "border-radius": "14px" } }, icon("scale")), h("h1", null, "Plumbline"), h("label.lab", null, "Access token", h("input.in", { id: "token", type: "password", autocomplete: "current-password", required: true })), h("p.err", { id: "why", role: "alert" }, message && message !== "Sign in first." ? message : ""), h("button.btn.primary", null, "Sign in")));
    $("token").focus();
  }
  async function start() {
    if (boot) load(boot);
    else {
      fill($("main"), h("div.none", { role: "status" }, "Loading"));
      try { me = me || "maya"; load(await api("GET", "/api/workspace")); }
      catch (e) { if (e.status === 401) return signIn(e.message); return fill($("main"), h("section.card", null, empty("Can't reach the server", btn("rotate-ccw", "Try again", { onclick: start })))); }
    }
    render();
  }
  window.addEventListener("hashchange", () => { if (D) { ui.groupOpen = ui.groupOpen && here()[0] === "production"; ui.open = ui.open && here()[0] === "compare"; ui.keys = null; ui.shown = false; render(); } });
  document.body.prepend(defs());
  start();
})();
