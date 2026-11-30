// Agents tab: live status of every session, plus runtimes, background tasks, MCP servers and automations.

import { h, fill, fmtInt, fmtTok, fmtAiu, fmtPct, fmtDur, fmtDateTime, timeEl, copyText, safeHttps, plural } from "./dom.js";
import { STATE_LABEL, badge, dot, meter, kpi, banner, empty, card, chips, searchBox, stackBar, legend, dataTable, note } from "./widgets.js";

const KIND = { chat: "Chat", project: "Project", coordinator: "Coordinator", agent: "Agent", ide: "IDE", internal: "Internal" };
const CLIENT = { app: "Copilot app", intellij: "IntelliJ", vscode: "VS Code", internal: "Internal", other: "Other" };
const RUNTIME_KIND = { server: "App server", headless: "Headless (IDE)" };
const RANK = { waiting: 0, error: 1, running: 2, stale: 3, idle: 4, closed: 5, archived: 6 };
const DAY = 864e5;
const ROW_LIMIT = 100;

const FILTERS = [
    { id: "live", label: "Live", title: "Sessions a runtime currently holds open, plus anything running or needing attention", test: (s) => s.loaded || s.attention || s.state === "running" },
    { id: "attention", label: "Needs attention", title: "Waiting on you, errors and stalled sessions", test: (s) => s.attention },
    { id: "running", label: "Running", title: "Sessions working right now", test: (s) => s.state === "running" },
    { id: "idle", label: "Idle", title: "Open but waiting for your next message", test: (s) => s.state === "idle" },
    { id: "recent", label: "Last 24 h", title: "Anything active in the last 24 hours", test: (s) => Date.now() - s.lastActivity < DAY },
    { id: "all", label: "All", title: "Every known session", test: () => true },
];

const view = { built: false, root: null };
const expanded = new Set();
const details = new Map();
const byId = new Map();
let searchText = "";
let showAllRows = false;

const shorten = (text, n) => (text && text.length > n ? `${text.slice(0, n - 1)}…` : text || "");
const midShorten = (text, n) => (text && text.length > n ? `${text.slice(0, Math.ceil(n * 0.4))}…${text.slice(-Math.floor(n * 0.6))}` : text || "");

function interleave(parts, sep = " · ") {
    const out = [];
    parts.filter(Boolean).forEach((p, i) => {
        if (i) out.push(sep);
        out.push(p);
    });
    return out;
}

function selectionInList() {
    const sel = getSelection();
    return !!(sel && !sel.isCollapsed && view.list && view.list.contains(sel.anchorNode));
}

function build(root, ui) {
    view.root = root;
    view.attn = h("div", { class: "attn" });
    view.kpis = h("div", { class: "kpis" });
    view.chips = h("div", { class: "toolbar-chips" });
    view.search = searchBox("Filter by title, project, model…", searchText, (v) => {
        searchText = v;
        showAllRows = false;
        ui.rerender();
    });
    const internal = h("input", { type: "checkbox" });
    internal.addEventListener("change", () => ui.setPref("showInternal", internal.checked));
    view.internal = internal;
    view.list = h("div", { class: "rows" });
    view.side = h("div", { class: "side" });
    root.replaceChildren(
        view.attn,
        view.kpis,
        h("div", { class: "toolbar" }, view.chips, h("div", { class: "toolbar-right" }, view.search, h("label", { class: "switch" }, internal, h("span", null, "Show internal")))),
        view.list,
        view.side,
    );
    view.built = true;
}

/** Returns false when the render was skipped (the user is selecting text), so the caller retries on the next poll. */
export function renderAgents(root, data, ui) {
    if (!view.built || view.root !== root) build(root, ui);
    else if (selectionInList()) return false;
    const sessions = data.sessions || [];
    byId.clear();
    for (const s of sessions) byId.set(s.id, s);
    paintAttention(sessions, ui);
    paintKpis(data, sessions, ui);
    paintToolbar(sessions, ui);
    paintList(sessions, ui);
    paintSide(data, sessions, ui);
    return true;
}

export function expandedIds() {
    return [...expanded];
}

export function refreshExpanded(ui) {
    for (const id of expanded) void loadDetail(id, ui);
}

function visibleBase(sessions, ui) {
    return sessions.filter((s) => ui.prefs.showInternal || s.kind !== "internal");
}

function paintAttention(sessions, ui) {
    const items = visibleBase(sessions, ui)
        .filter((s) => s.attention)
        .sort((a, b) => (RANK[a.state] ?? 9) - (RANK[b.state] ?? 9))
        .slice(0, 5);
    view.attn.replaceChildren(
        ...items.map((s) =>
            banner(
                s.state === "error" ? "bad" : "warn",
                h("span", { class: "banner-text" }, h("strong", null, shorten(s.title || "Untitled", 70)), " — ", s.detail, s.stateSince ? [" · ", timeEl(s.stateSince, "elapsed")] : null),
                h("button", { type: "button", class: "mini-btn", onclick: () => focusSession(s.id, ui) }, "Show"),
            ),
        ),
    );
}

function paintKpis(data, sessions, ui) {
    // Same visible set as the filter chips, so the headline numbers never disagree with the list below.
    const base = visibleBase(sessions, ui);
    const count = (id) => base.filter(FILTERS.find((f) => f.id === id).test).length;
    const running = count("running");
    const attention = count("attention");
    const waiting = base.filter((s) => s.state === "waiting").length;
    const fullest = base
        .filter((s) => s.loaded && s.ctx && s.ctx.limit)
        .sort((a, b) => b.ctx.pct - a.ctx.pct)[0];
    const mcp = (data.mcp || []).filter((m) => m.enabled);
    const down = mcp.filter((m) => m.status !== "connected");
    const src = data.live || {};
    const mcpKnown = src.mode !== "none";
    const fullTone = fullest ? (fullest.ctx.pct >= 80 ? "bad" : fullest.ctx.pct >= 60 ? "warn" : "") : "";
    view.kpis.replaceChildren(
        kpi({ label: "Running", value: fmtInt(running), sub: running ? "agents working now" : "nothing running", tone: running ? "good" : "" }),
        kpi({ label: "Needs attention", value: fmtInt(attention), sub: waiting ? `${fmtInt(waiting)} waiting on you` : attention ? "errors or stalled" : "all clear", tone: attention ? "warn" : "good" }),
        kpi({ label: "Live sessions", value: fmtInt(count("live")), sub: plural((data.counts || {}).runtimes || 0, "runtime") }),
        kpi({ label: "Fullest context", value: fullest ? fmtPct(fullest.ctx.pct) : "–", sub: fullest ? shorten(fullest.title, 28) : "no live session", tone: fullTone, title: "Auto-compaction starts at 80%" }),
        kpi({
            label: "MCP servers",
            value: mcpKnown ? `${mcp.length - down.length}/${mcp.length}` : "–",
            sub: !mcpKnown ? (src.standalone ? "needs a Copilot session" : "not available") : down.length ? `${down.map((m) => m.name).join(", ")} down` : mcp.length ? "all connected" : "none configured",
            tone: mcpKnown ? (down.length ? "bad" : mcp.length ? "good" : "") : "",
            title: src.mode === "snapshot" ? `Status as saved ${fmtDateTime(src.at)}, not live` : "",
        }),
        kpi({ label: "Last 24 h", value: fmtInt(count("recent")), sub: `of ${plural(base.length, "session")}` }),
    );
}

function paintToolbar(sessions, ui) {
    const base = visibleBase(sessions, ui);
    view.chips.replaceChildren(
        chips(
            FILTERS.map((f) => ({ id: f.id, label: f.label, title: f.title, count: base.filter(f.test).length })),
            ui.prefs.filter,
            (id) => {
                showAllRows = false;
                ui.setPref("filter", id);
            },
            "Session filter",
        ),
    );
    view.internal.checked = !!ui.prefs.showInternal;
}

function matches(s, terms) {
    if (!terms.length) return true;
    const hay = [s.title, s.project, s.branch, s.model, s.agent, s.client, s.kind, s.state, s.short, s.id, s.cwd].join(" ").toLowerCase();
    return terms.every((t) => hay.includes(t));
}

function saveFocus() {
    const el = document.activeElement;
    const row = el && el.closest && el.closest(".row[data-id]");
    return row && view.list.contains(row) ? { id: row.dataset.id, sum: el.classList.contains("row-sum") } : null;
}

function restoreFocus(saved) {
    if (!saved || !saved.sum) return;
    const row = view.list.querySelector(`.row[data-id="${CSS.escape(saved.id)}"] .row-sum`);
    if (row) row.focus({ preventScroll: true });
}

function paintList(sessions, ui) {
    const filter = FILTERS.find((f) => f.id === ui.prefs.filter) || FILTERS[0];
    const terms = searchText.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = visibleBase(sessions, ui)
        .filter((s) => filter.test(s) && matches(s, terms))
        .sort((a, b) => (RANK[a.state] ?? 9) - (RANK[b.state] ?? 9) || b.lastActivity - a.lastActivity);
    const shown = showAllRows ? rows : rows.slice(0, ROW_LIMIT);
    const saved = saveFocus();
    let message = null;
    if (!rows.length) {
        message = empty(
            terms.length ? "No sessions match your search." : filter.id === "live" ? "No live sessions right now. Try “Last 24 h” or “All” to see recent history." : "No sessions in this view.",
        );
    }
    fill(
        view.list,
        shown.map((s) => sessionRow(s, ui)),
        message,
        rows.length > shown.length
            ? h(
                  "button",
                  {
                      type: "button",
                      class: "more",
                      onclick: () => {
                          showAllRows = true;
                          ui.rerender();
                      },
                  },
                  `Show all ${fmtInt(rows.length)} sessions`,
              )
            : null,
    );
    restoreFocus(saved);
}

function ctxOf(s) {
    return s.ctx && s.ctx.limit ? s.ctx : null;
}

function subLine(s) {
    const bits = [];
    if (s.state === "running") {
        const cur = s.current;
        if (cur && cur.name && cur.name !== "thinking") bits.push(["Running ", h("code", null, cur.name), " ", timeEl(cur.since, "elapsed")]);
        else bits.push(["Thinking ", cur && cur.since ? timeEl(cur.since, "elapsed") : null]);
        if (s.busySince) bits.push(["busy for ", timeEl(s.busySince, "elapsed")]);
        if (s.pending && s.pending.subagents) bits.push(`${plural(s.pending.subagents, "sub-agent")} working`);
        if (s.quiet) bits.push(["no events for ", timeEl(s.lastActivity, "elapsed")]);
    } else {
        bits.push(s.detail);
        if (s.stateSince && (s.state === "waiting" || s.state === "error")) bits.push(["for ", timeEl(s.stateSince, "elapsed")]);
    }
    return interleave(bits);
}

function metaBadges(s) {
    const kind = KIND[s.kind] || s.kind;
    const client = CLIENT[s.client] || s.client;
    const out = [badge(kind, "kind")];
    if (client !== kind) out.push(badge(client, "client"));
    if (s.model) out.push(badge(s.effort ? `${s.model} · ${s.effort}` : s.model, "model"));
    if (s.agent) out.push(badge(`agent: ${s.agent}`, "agent"));
    if (s.origin) out.push(badge(`⏱ ${s.origin.name}`, "origin", `Started by workflow “${s.origin.name}”${s.origin.status ? ` (${s.origin.status})` : ""}`));
    if (s.scheduled) out.push(badge("Scheduled", "sched", "Has an active session automation"));
    if (s.project) out.push(h("span", { class: "meta-text" }, s.project));
    if (s.branch) out.push(h("span", { class: "meta-text mono" }, `⎇ ${shorten(s.branch, 40)}`));
    if (s.pr && s.pr.n) out.push(badge(`PR #${s.pr.n}${s.pr.state ? ` · ${s.pr.state}` : ""}`, `pr ${String(s.pr.state || "").toLowerCase()}`));
    if (s.diff && (s.diff.add || s.diff.del)) {
        out.push(h("span", { class: "badge diff", title: `${fmtInt(s.diff.files)} files changed` }, h("span", { class: "add" }, `+${fmtInt(s.diff.add)}`), " ", h("span", { class: "del" }, `−${fmtInt(s.diff.del)}`)));
    }
    return out;
}

function sessionRow(s, ui) {
    const open = expanded.has(s.id);
    const ctx = ctxOf(s);
    const box = h("div", { class: "detail", "data-detail": s.id });
    box.hidden = !open;
    const sum = h(
        "button",
        { type: "button", class: "row-sum", "aria-expanded": String(open), onclick: () => toggle(s.id, ui) },
        h("span", { class: "dotcell" }, dot(s.state)),
        h(
            "span",
            { class: "row-main" },
            h("span", { class: "row-title" }, h("span", { class: `state-pill s-${s.state}` }, STATE_LABEL[s.state] || s.state), h("span", { class: "title", title: s.title }, s.title || "Untitled"), s.isHost ? badge("this session", "host", "The session that opened this dashboard") : null),
            h("span", { class: "row-meta" }, metaBadges(s)),
            h("span", { class: "row-sub" }, subLine(s)),
        ),
        h(
            "span",
            { class: "metrics" },
            ctx
                ? h("span", { class: "ctx", title: `${fmtInt(ctx.tokens)} of ${fmtInt(ctx.limit)} tokens in the context window` }, meter(ctx.pct, { label: `Context ${Math.round(ctx.pct)}% full` }), h("span", { class: "pct" }, fmtPct(ctx.pct)), h("span", { class: "tok" }, `${fmtTok(ctx.tokens)}/${fmtTok(ctx.limit)}`))
                : h("span", { class: "ctx dim" }, "context n/a"),
            h("span", { class: "aiu", title: "AI units used by this session" }, s.aiu ? `${fmtAiu(s.aiu)} AIU` : "–"),
            h("span", { class: "when" }, timeEl(s.lastActivity, "ago")),
        ),
        h("span", { class: "chev", "aria-hidden": "true" }),
    );
    const row = h("article", { class: `row s-${s.state}${s.attention ? " attn" : ""}${s.isHost ? " host" : ""}`, "data-id": s.id }, sum, box);
    if (open) fillDetail(box, s, details.get(s.id), ui);
    return row;
}

function toggle(id, ui) {
    const row = view.list.querySelector(`.row[data-id="${CSS.escape(id)}"]`);
    const box = row && row.querySelector(".detail");
    const btn = row && row.querySelector(".row-sum");
    if (expanded.has(id)) {
        expanded.delete(id);
        if (box) box.hidden = true;
        if (btn) btn.setAttribute("aria-expanded", "false");
        return;
    }
    expanded.add(id);
    if (box) box.hidden = false;
    if (btn) btn.setAttribute("aria-expanded", "true");
    paintDetail(id, ui);
    void loadDetail(id, ui);
}

async function loadDetail(id, ui) {
    const prev = details.get(id) || {};
    if (prev.loading) return;
    details.set(id, { ...prev, loading: true });
    try {
        const data = await ui.fetchJson(`session/${id}`);
        details.set(id, { at: Date.now(), data, error: "" });
    } catch (e) {
        details.set(id, { at: Date.now(), data: prev.data, error: String((e && e.message) || e) });
    }
    paintDetail(id, ui);
}

function paintDetail(id, ui) {
    const s = byId.get(id);
    const box = view.list && view.list.querySelector(`.detail[data-detail="${CSS.escape(id)}"]`);
    if (s && box && !box.hidden) fillDetail(box, s, details.get(id), ui);
}

function focusSession(id, ui) {
    searchText = "";
    view.search.value = "";
    const s = byId.get(id);
    const filter = FILTERS.find((f) => f.id === ui.prefs.filter) || FILTERS[0];
    if (s && !filter.test(s)) ui.setPref("filter", "all");
    expanded.add(id);
    void loadDetail(id, ui);
    ui.rerender();
    requestAnimationFrame(() => {
        const el = view.list.querySelector(`.row[data-id="${CSS.escape(id)}"]`);
        if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
}

function kv(pairs) {
    return h(
        "dl",
        { class: "kv" },
        pairs.filter((p) => p && p[1] !== "" && p[1] !== null && p[1] !== undefined).map(([k, v]) => [h("dt", null, k), h("dd", null, v)]),
    );
}

function copyButton(text, label = "Copy") {
    const btn = h("button", { type: "button", class: "mini-btn" }, label);
    btn.addEventListener("click", async () => {
        const ok = await copyText(text);
        btn.textContent = ok ? "Copied" : "Copy failed";
        setTimeout(() => {
            btn.textContent = label;
        }, 1200);
    });
    return btn;
}

function ctxBlock(s) {
    const ctx = ctxOf(s);
    if (!ctx) return null;
    const free = Math.max(0, ctx.limit - ctx.tokens);
    const split = ctx.system + ctx.tools + ctx.conv > 0;
    const segs = split
        ? [
              { key: "system", label: "System prompt", value: ctx.system, text: fmtTok(ctx.system) },
              { key: "tools", label: "Tool definitions", value: ctx.tools, text: fmtTok(ctx.tools) },
              { key: "conversation", label: "Conversation", value: ctx.conv, text: fmtTok(ctx.conv) },
              { key: "free", label: "Free", value: free, text: fmtTok(free) },
          ]
        : [
              { key: "conversation", label: "Used", value: ctx.tokens, text: fmtTok(ctx.tokens) },
              { key: "free", label: "Free", value: free, text: fmtTok(free) },
          ];
    return h(
        "div",
        { class: "dblock" },
        h("h3", null, "Context window"),
        stackBar(segs, { marker: { at: 80, label: "Auto-compaction starts at 80%" } }),
        legend(segs.map((x) => ({ key: x.key, label: x.label, text: x.text }))),
        split ? null : note("This client does not report a system/tools/conversation split."),
    );
}

function usageBlock(s, d) {
    return h(
        "div",
        { class: "dblock" },
        h("h3", null, "Usage"),
        kv([
            ["AIU", s.aiu ? fmtAiu(s.aiu) : "–"],
            ["Model calls", d && d.usage ? fmtInt(d.usage.calls) : "…"],
            ["Your messages", d ? fmtInt(d.userMsgs) : "…"],
            ["Tokens", s.tokens ? `${fmtTok(s.tokens.input)} in (${fmtTok(s.tokens.cached)} cached) · ${fmtTok(s.tokens.output)} out` : ""],
        ]),
    );
}

function liveBlock(s, d) {
    const rows = [];
    const perms = d ? d.pendingPerms : [];
    const tools = d ? d.pendingTools : [];
    for (const p of perms) rows.push(h("li", null, badge("approval", "warn"), ` ${p.kind} · waiting `, timeEl(p.ts, "elapsed")));
    for (const t of tools) rows.push(h("li", null, badge("tool", ""), " ", h("code", null, t.name), " · ", timeEl(t.ts, "elapsed")));
    for (const a of s.subagents || []) rows.push(h("li", null, badge("sub-agent", "agent"), ` ${a.name}${a.model ? ` (${a.model})` : ""} · `, timeEl(a.since, "elapsed")));
    for (const e of d ? d.errors : []) rows.push(h("li", null, badge("error", "bad"), ` ${shorten(`${e.type ? `${e.type}: ` : ""}${e.message || ""}`, 140)} · `, timeEl(e.ts, "ago")));
    if (!rows.length) return null;
    return h("div", { class: "dblock" }, h("h3", null, "In flight"), h("ul", { class: "plain" }, rows));
}

function recentBlock(d) {
    const recent = d && d.recent ? d.recent.slice(-12).reverse() : [];
    if (!recent.length) return null;
    return h(
        "div",
        { class: "dblock" },
        h("h3", null, "Latest tool calls"),
        h("div", { class: "calls" }, recent.map((c) => h("span", { class: `call ${c.ok ? "ok" : "fail"}`, title: `${c.ok ? "Succeeded" : "Failed"} after ${fmtInt(c.ms)} ms` }, h("code", null, c.name), h("small", null, c.ms >= 1000 ? fmtDur(c.ms) : `${fmtInt(c.ms)}ms`)))),
    );
}

function toolsBlock(d) {
    const tools = d && d.tools ? d.tools : [];
    if (!tools.length) return null;
    return h(
        "div",
        { class: "dblock" },
        h("h3", null, "Most-used tools in this session"),
        dataTable({
            cols: [
                { key: "name", label: "Tool", cls: "name", render: (r) => h("code", null, r.name) },
                { key: "calls", label: "Calls", num: true, render: (r) => fmtInt(r.calls) },
                { key: "fails", label: "Fails", num: true, render: (r) => (r.fails ? h("span", { class: "bad-text" }, fmtInt(r.fails)) : "0") },
                { key: "avgOut", label: "Avg output", num: true, title: "Average tokens each result adds to the context", render: (r) => fmtTok(r.avgOut) },
            ],
            rows: tools,
        }),
    );
}

function usedBlock(d) {
    const skills = d && d.skills ? d.skills : [];
    const agents = d && d.subagentRuns ? d.subagentRuns : [];
    if (!skills.length && !agents.length) return null;
    return h(
        "div",
        { class: "dblock" },
        skills.length ? [h("h3", null, "Skills used"), h("div", { class: "tags" }, skills.map((k) => badge(`${k.name} ×${k.uses}`, "skill")))] : null,
        agents.length ? [h("h3", null, "Sub-agents run"), h("div", { class: "tags" }, agents.map((k) => badge(`${k.name} ×${k.runs}`, "agent")))] : null,
    );
}

function compactionsBlock(d) {
    const list = d && d.compactions ? d.compactions : [];
    if (!list.length) return null;
    return h(
        "div",
        { class: "dblock" },
        h("h3", null, "Recent compactions"),
        h("ul", { class: "plain" }, list.slice().reverse().map((c) => h("li", null, `${fmtTok(c.pre)} → ${fmtTok(c.post)} tokens`, c.trigger ? ` · ${c.trigger}` : "", c.durMs ? ` · ${fmtDur(c.durMs)}` : "", " · ", timeEl(c.ts, "ago"), c.ok ? null : badge("failed", "bad")))),
    );
}

function fillDetail(box, s, entry, ui) {
    const d = entry && entry.data ? entry.data : null;
    const pr = s.pr && s.pr.n ? safeHttps(s.pr.url) : "";
    const parent = s.parent ? byId.get(s.parent) : null;
    const facts = kv([
        ["Session", h("span", { class: "idline" }, h("code", null, s.id), copyButton(s.id))],
        ["Runs in", `${CLIENT[s.client] || s.client}${s.pid ? ` · runtime ${s.pid}` : ""}`],
        ["Status", s.detail],
        ["Project", s.project],
        ["Branch", s.branch],
        ["Folder", s.cwd ? h("span", { title: s.cwd, class: "mono" }, midShorten(s.cwd, 52)) : ""],
        ["Pull request", s.pr && s.pr.n ? (pr ? h("a", { href: pr, target: "_blank", rel: "noopener noreferrer" }, `#${s.pr.n}${s.pr.state ? ` (${s.pr.state})` : ""}`) : `#${s.pr.n}`) : ""],
        ["Workflow", s.origin ? `${s.origin.name}${s.origin.status ? ` · ${s.origin.status}` : ""}` : ""],
        ["Parent", s.parent ? (parent ? shorten(parent.title, 60) : s.parent.slice(0, 8)) : ""],
        ["Children", s.children ? fmtInt(s.children) : ""],
        ["Created", s.createdAt ? `${fmtDateTime(s.createdAt)}` : ""],
        ["Last activity", s.lastActivity ? timeEl(s.lastActivity, "ago") : ""],
    ]);
    let status = null;
    if (!entry || (entry.loading && !d)) status = note("Loading details…");
    else if (entry.error) status = banner("warn", `Could not load details: ${entry.error}`);
    box.replaceChildren(
        h(
            "div",
            { class: "dgrid" },
            h("div", { class: "dcol" }, h("div", { class: "dblock" }, h("h3", null, "Details"), facts), ctxBlock(s), usageBlock(s, d)),
            h("div", { class: "dcol" }, status, liveBlock(s, d), recentBlock(d), toolsBlock(d), usedBlock(d), compactionsBlock(d)),
        ),
        h(
            "div",
            { class: "detail-actions" },
            h("button", { type: "button", class: "btn", onclick: () => ui.analyse(s.id, s.title || "Untitled") }, "Analyse this session →"),
        ),
    );
}

function runtimesCard(data, ui) {
    const rows = data.runtimes || [];
    return card(
        "runtimes",
        "Runtimes",
        { hint: "Processes hosting sessions", collapsed: !!ui.prefs.collapsed.runtimes, onToggle: ui.togglePanel },
        dataTable({
            cols: [
                { key: "pid", label: "PID", render: (r) => h("code", null, String(r.pid)) },
                { key: "kind", label: "Type", cls: "name", render: (r) => [RUNTIME_KIND[r.kind] || r.kind, r.host ? [" ", badge("hosts this dashboard", "host")] : null] },
                { key: "sessions", label: "Sessions", num: true, render: (r) => `${fmtInt(r.running)} running / ${fmtInt(r.sessions)}` },
                { key: "uptimeSec", label: "Uptime", num: true, cls: "wide", render: (r) => fmtDur(r.uptimeSec * 1000) },
                { key: "rssMb", label: "Memory", num: true, render: (r) => `${fmtInt(r.rssMb)} MB` },
                { key: "cpu", label: "CPU", num: true, cls: "wide", render: (r) => `${(r.cpu || 0).toFixed(1)}%` },
                { key: "clients", label: "Clients", cls: "wide", render: (r) => (r.clients || []).map((c) => CLIENT[c] || c).join(", ") },
            ],
            rows,
            emptyText: "No Copilot runtimes found.",
        }),
    );
}

function mcpCard(data, ui) {
    const src = data.live || {};
    const servers = data.mcp || [];
    const stateOf = (m) => (!m.enabled ? "closed" : m.status === "connected" ? "running" : m.status === "needs-auth" ? "waiting" : "error");
    const hint = src.mode === "snapshot" ? h("span", null, "Snapshot saved ", timeEl(src.at, "ago")) : "As seen from the session that opened this dashboard";
    return card(
        "mcp",
        "MCP servers",
        { hint, collapsed: !!ui.prefs.collapsed.mcp, onToggle: ui.togglePanel },
        servers.length
            ? h(
                  "ul",
                  { class: "plain servers" },
                  servers.map((m) =>
                      h(
                          "li",
                          { class: "server" },
                          dot(stateOf(m)),
                          h("strong", null, m.name),
                          badge(m.source, "kind"),
                          h("span", { class: `srv-status ${stateOf(m)}` }, m.enabled ? m.status : "disabled"),
                          m.error ? h("span", { class: "srv-error", title: m.error }, shorten(m.error, 160)) : null,
                      ),
                  ),
              )
            : empty(src.mode === "none" && src.standalone ? "MCP status comes from a Copilot session. Open the AI ops canvas there once and it shows up here." : "No MCP servers configured."),
    );
}

function tasksCard(sessions, ui) {
    const host = sessions.find((s) => s.isHost);
    const tasks = host && host.tasks ? host.tasks : [];
    if (!tasks.length) return null;
    return card(
        "tasks",
        "Background tasks",
        { hint: "Shell commands and agents started by this session", collapsed: !!ui.prefs.collapsed.tasks, onToggle: ui.togglePanel },
        h(
            "ul",
            { class: "plain tasks" },
            tasks.map((t) =>
                h(
                    "li",
                    null,
                    badge(t.kind, "kind"),
                    h("span", { class: "task-desc" }, shorten(t.desc || t.name || "", 90)),
                    badge(t.status, t.status === "running" ? "good" : t.status === "failed" ? "bad" : ""),
                    t.startedAt ? timeEl(t.startedAt, t.status === "running" ? "elapsed" : "ago") : null,
                    t.pid ? h("code", { class: "dim" }, `pid ${t.pid}`) : null,
                ),
            ),
        ),
    );
}

function automationsCard(data, ui) {
    const list = data.automations || [];
    if (!list.length) return null;
    return card(
        "automations",
        "Automations",
        { hint: "Scheduled and recurring work", collapsed: !!ui.prefs.collapsed.automations, onToggle: ui.togglePanel },
        dataTable({
            cols: [
                { key: "name", label: "Name", render: (a) => [a.name, a.paused ? [" ", badge("paused", "")] : null] },
                { key: "kind", label: "Type", render: (a) => badge(a.kind, "kind") },
                { key: "schedule", label: "Schedule" },
                { key: "lastRun", label: "Last run", render: (a) => (a.lastRun ? [timeEl(a.lastRun, "ago"), a.lastStatus ? [" ", badge(a.lastStatus, a.lastStatus === "failed" ? "bad" : "")] : null] : "never") },
                { key: "nextRun", label: "Next run", render: (a) => (a.nextRun && !a.paused ? timeEl(a.nextRun, "ago") : "–") },
            ],
            rows: list,
        }),
    );
}

function paintSide(data, sessions, ui) {
    fill(
        view.side,
        runtimesCard(data, ui),
        tasksCard(sessions, ui),
        automationsCard(data, ui),
        mcpCard(data, ui),
        note("Status is derived from local session files and the process list, so it can lag by a few seconds. Repository-trust prompts are not visible from disk, and IDE sessions only report what their event log records."),
    );
}
