// Context & tools tab: what every request carries, what is actually used, and where the AIU go.
// Re-rendered from scratch on every update; anything the user can change lives in `st` (or in saved prefs).

import { h, s, fill, clamp, plural, fmtInt, fmtTok, fmtAiu, fmtPct, fmtDur, fmtDateTime, timeEl, captureFocus, restoreFocus } from "./dom.js";
import { badge, kpi, banner, empty, note, card, chips, searchBox, stackBar, legend, dataTable, nextSort } from "./widgets.js";

const TOOL_LIMIT = 25;
const SKILL_LIMIT = 15;
const SESSION_LIMIT = 15;
const SEV = { high: "High", medium: "Medium", low: "Low", info: "Info" };
const SEV_ORDER = ["high", "medium", "low", "info"];
const APPROVAL = { shell: "Shell commands", write: "File writes", read: "File reads", mcp: "MCP tools", url: "URLs", "custom-tool": "Custom tools", memory: "Memory", hook: "Hooks" };

const st = {
    recFilter: "all",
    openRecs: new Set(),
    seenRecs: new Set(),
    group: "",
    toolSearch: "",
    toolSort: null,
    toolsAll: false,
    elseSort: { key: "calls", dir: "desc" },
    elseAll: false,
    skillView: "all",
    skillSort: { key: "uses", dir: "desc" },
    skillsAll: false,
    agentSort: { key: "runs", dir: "desc" },
    hogSort: { key: "outTokens", dir: "desc" },
    sessionSort: { key: "aiu", dir: "desc" },
    sessionsAll: false,
    howOpen: false,
};

const shorten = (text, n) => (text && text.length > n ? `${text.slice(0, n - 1)}…` : text || "");
const windowText = (d) => (d === 1 ? "the last 24 hours" : d === 0 ? "all time" : Number.isFinite(d) ? `the last ${d} days` : "this window");
const strong = (t) => h("strong", null, t);
/** Names wrap after "_", "-", "." and "/" rather than in the middle of a word. */
const code = (t) => h("code", null, String(t ?? "").split(/(?<=[_\-./:])/).flatMap((part, i) => (i ? [h("wbr"), part] : [part])));
const lastUsed = (ts) => (ts ? timeEl(ts, "ago") : h("span", { class: "dim" }, "never"));
const srcLabel = (x) => (x === "builtin" ? "built-in" : x || "");
const failCell = (n) => (n ? h("span", { class: "bad-text" }, fmtInt(n)) : "0");
const isCollapsed = (ui, id, fallback = false) => (ui.prefs.collapsed[id] === undefined ? fallback : !!ui.prefs.collapsed[id]);

function fmtDay(day) {
    const [y, m, d] = String(day).split("-").map(Number);
    return Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d) ? new Date(y, m - 1, d).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : String(day);
}

/** A collapsible card whose open/closed state is remembered in the saved prefs. `opts.fold` = collapsed until the user opens it. */
function sec(ui, id, title, opts, ...body) {
    return card(id, title, { ...opts, collapsed: isCollapsed(ui, id, opts && opts.fold), onToggle: ui.togglePanel }, ...body);
}

/** A block that can repaint itself (sorting, "show all", search) without rebuilding the whole tab. */
function region(build) {
    const el = h("div", { class: "region" });
    const paint = () => {
        const saved = captureFocus(el);
        fill(el, build(paint));
        restoreFocus(document, saved);
    };
    paint();
    return { el, paint };
}

function selecting(root) {
    const sel = getSelection();
    return !!(sel && !sel.isCollapsed && root.contains(sel.anchorNode));
}

const hasInventory = (data) => !!(data.host && data.host.toolsAvailable && data.tools && data.tools.summary && data.tools.summary.offered > 0);
// Where the offered toolset comes from, for use in sentences.
const inventoryFrom = (data) => (data.host && data.host.source === "snapshot" ? "the saved snapshot" : "the session that opened this dashboard");

/* ---------- banners and headline numbers ---------- */

function banners(data, ui) {
    const out = [];
    const sc = data.scope;
    if (sc && sc.kind === "session") {
        out.push(
            banner(
                "info",
                h("span", { class: "banner-text" }, "Showing one session: ", strong(shorten(sc.title || "Untitled", 70)), `. Usage and cost are for it alone; the tools offered ${data.host && data.host.source === "snapshot" ? "come from the saved snapshot" : "still come from the session that opened this dashboard"}.`),
                h("button", { type: "button", class: "mini-btn", onclick: () => ui.clearScope() }, "Show all sessions"),
            ),
        );
    }
    const ix = data.index;
    if (ix && ix.partial) out.push(banner("info", `Still reading session history (${fmtInt(ix.indexed)} of ${fmtInt(ix.total)} sessions). Figures below are partial and fill in automatically.`));
    if (!hasInventory(data)) {
        out.push(
            banner(
                "warn",
                data.host && data.host.standalone
                    ? "No tool inventory has been saved yet, so offered-versus-used comparisons are unavailable. Open the AI ops canvas once from a Copilot session and it is reused here. Usage counts still include every tool call."
                    : "The tool inventory could not be read from the session that opened this dashboard, so offered-versus-used comparisons are unavailable. Usage counts still include every tool call.",
            ),
        );
    } else if (data.host.source === "snapshot") {
        out.push(
            banner(
                "info",
                h(
                    "span",
                    { class: "banner-text" },
                    "Tools, skills and MCP servers come from a snapshot saved ",
                    timeEl(data.host.at, "ago"),
                    data.host.title ? [" in “", shorten(data.host.title, 50), "”"] : null,
                    ". Usage and cost are read live.",
                ),
            ),
        );
    }
    const db = data.diagnostics && data.diagnostics.db;
    if (db && db.ok === false) out.push(banner("warn", `The Copilot usage database could not be read${db.error ? ` (${shorten(String(db.error), 120)})` : ""}, so cost and context figures may be incomplete.`));
    return out.length ? h("div", { class: "banners" }, out) : null;
}

function kpiStrip(data) {
    const c = data.cost || {};
    const cold = c.cold || {};
    const td = c.toolDef || {};
    const t = (data.tools && data.tools.summary) || {};
    const inv = hasInventory(data);
    const usedCount = inv ? t.used : ((data.tools && data.tools.elsewhere) || []).length;
    const none = !c.calls;
    return h(
        "div",
        { class: "kpis" },
        kpi({ label: "AIU used", value: fmtAiu(c.totalAiu), sub: `${fmtInt(c.calls)} model calls`, title: "AI units consumed in this window" }),
        kpi({ label: "Per message", value: c.userMsgs ? fmtAiu(c.aiuPerUserMsg) : "–", sub: `${plural(c.userMsgs, "message")} from you`, title: "AIU per message you sent, including everything the agent did to answer it" }),
        kpi({ label: "Cache hit", value: none ? "–" : fmtPct(c.cacheHitPct), sub: "of input read from cache", tone: none ? "" : c.cacheHitPct >= 90 ? "good" : c.cacheHitPct >= 75 ? "" : "warn", title: "Cached input costs a tenth of uncached input" }),
        kpi({
            label: "Cold-cache cost",
            value: none ? "–" : fmtPct(cold.sharePct),
            sub: cold.excessAiu ? `≈ ${fmtAiu(cold.excessAiu)} AIU re-written` : "no expired caches",
            tone: none ? "" : cold.sharePct >= 20 ? "bad" : cold.sharePct >= 8 ? "warn" : "good",
            title: "Upper bound on the share of AIU spent re-writing a prompt cache that expired while a session sat idle",
        }),
        kpi({ label: "Tool definitions", value: none ? "–" : fmtPct(td.sharePct), sub: td.avgTokens ? `≈ ${fmtTok(td.avgTokens)} tokens on every call` : "", tone: td.sharePct >= 20 ? "warn" : "", title: "Share of AIU spent re-sending tool definitions with every request" }),
        kpi({
            label: "Tools used",
            value: inv ? `${fmtInt(t.used)}/${fmtInt(t.offered)}` : fmtInt(usedCount),
            sub: inv ? (t.unusedLoaded ? `${fmtInt(t.unusedLoaded)} loaded but unused` : "every loaded tool is used") : "inventory unavailable",
            tone: inv && t.unusedLoaded >= 10 ? "warn" : "",
            title: "Tools called at least once, out of the tools the session offers",
        }),
    );
}

/* ---------- recommendations ---------- */

function recItem(r) {
    const open = st.openRecs.has(r.id);
    const body = h(
        "div",
        { class: "rec-body" },
        r.detail ? h("p", null, r.detail) : null,
        r.evidence && r.evidence.length ? h("ul", { class: "evidence" }, r.evidence.map((e) => h("li", null, e))) : null,
        r.action ? h("p", { class: "rec-action" }, strong("What to do: "), r.action) : null,
    );
    body.hidden = !open;
    const sum = h(
        "button",
        { type: "button", class: "rec-sum", "aria-expanded": String(open) },
        h("span", { class: "chev", "aria-hidden": "true" }),
        h("span", { class: `sev ${r.severity}` }, SEV[r.severity] || r.severity),
        h("span", { class: "rec-title" }, r.title),
        r.impact ? h("span", { class: "rec-impact" }, r.impact) : null,
    );
    sum.addEventListener("click", () => {
        const opening = body.hidden;
        body.hidden = !opening;
        sum.setAttribute("aria-expanded", String(opening));
        if (opening) st.openRecs.add(r.id);
        else st.openRecs.delete(r.id);
    });
    return h("article", { class: `rec ${r.severity}`, "data-rec": r.id }, sum, body);
}

function recsCard(data, ui) {
    const recs = data.recs || [];
    for (const r of recs) {
        if (st.seenRecs.has(r.id)) continue;
        st.seenRecs.add(r.id);
        if (r.severity === "high") st.openRecs.add(r.id);
    }
    const counts = {};
    for (const r of recs) counts[r.severity] = (counts[r.severity] || 0) + 1;
    if (st.recFilter !== "all" && !counts[st.recFilter]) st.recFilter = "all";
    const shown = recs.filter((r) => st.recFilter === "all" || r.severity === st.recFilter);
    const items = [{ id: "all", label: "All", count: recs.length }, ...SEV_ORDER.filter((k) => counts[k]).map((k) => ({ id: k, label: SEV[k], count: counts[k] }))];
    return sec(
        ui,
        "recs",
        "What to improve",
        { hint: recs.length ? `${plural(recs.length, "suggestion")}, most important first` : "" },
        recs.length > 1
            ? chips(
                  items,
                  st.recFilter,
                  (id) => {
                      st.recFilter = id;
                      ui.rerender();
                  },
                  "Filter by severity",
              )
            : null,
        recs.length ? h("div", { class: "recs" }, shown.map(recItem)) : empty(`Nothing stands out in ${windowText(data.windowDays)}: no waste worth acting on.`),
    );
}

/* ---------- context window ---------- */

function sparkline(series, limit, compactAt) {
    const W = 600;
    const H = 120;
    const pts = (series || []).filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v));
    if (pts.length < 2 || !limit) return null;
    const t0 = pts[0].t;
    const t1 = pts[pts.length - 1].t;
    const span = t1 - t0;
    const px = (p, i) => (span > 0 ? ((p.t - t0) / span) * W : (i / (pts.length - 1)) * W);
    const py = (v) => H - clamp(v / limit, 0, 1) * H;
    const line = pts.map((p, i) => `${px(p, i).toFixed(1)},${py(p.v).toFixed(1)}`).join(" ");
    const yc = py((limit * compactAt) / 100);
    const peak = Math.max(...pts.map((p) => p.v));
    const svg = s(
        "svg",
        { class: "spark", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", role: "img", "aria-label": `Context size over time, peaking at ${fmtPct((peak / limit) * 100)} of the window` },
        s("line", { class: "spark-limit", x1: 0, x2: W, y1: yc, y2: yc }),
        s("polygon", { class: "spark-area", points: `0,${H} ${line} ${W},${H}` }),
        s("polyline", { class: "spark-line", points: line, fill: "none" }),
    );
    return h(
        "div",
        { class: "chart" },
        h("h3", null, "Context size over time"),
        svg,
        h("div", { class: "axis" }, h("span", null, fmtDateTime(t0)), h("span", null, "dashed line: auto-compaction"), h("span", null, fmtDateTime(t1))),
    );
}

function budgetCard(data, ui) {
    const b = data.budget;
    const scoped = data.scope && data.scope.kind === "session";
    const hint = b && b.title ? `${shorten(b.title, 48)}${scoped ? "" : ` · ${inventoryFrom(data)}`}` : "";
    if (!b) return sec(ui, "budget", "Context window", {}, empty("No session available to measure."));
    if (!b.available) return sec(ui, "budget", "Context window", { hint }, empty("This session has not reported its context window yet. Send a message and it will appear here."));
    const split = b.hasBreakdown;
    const segs = split
        ? [
              { key: "system", label: "System prompt", value: b.system },
              { key: "tools", label: "Tool definitions", value: b.tools },
              { key: "conversation", label: "Conversation", value: b.conversation },
              { key: "free", label: "Free", value: b.free },
          ]
        : [
              { key: "conversation", label: "Used", value: b.current },
              { key: "free", label: "Free", value: b.free },
          ];
    for (const x of segs) x.text = `${fmtTok(x.value)} · ${fmtPct((x.value / b.limit) * 100)}`;
    const past = b.pct >= b.compactAtPct;
    return sec(
        ui,
        "budget",
        "Context window",
        { hint },
        h("p", { class: "lead" }, strong(fmtPct(b.pct)), ` of the ${fmtTok(b.limit)}-token window is in use (${fmtTok(b.current)} tokens). Auto-compaction starts at ${b.compactAtPct}%`, past ? " and this session is past it." : "."),
        stackBar(segs, { marker: { at: b.compactAtPct, label: `Auto-compaction starts at ${b.compactAtPct}%` } }),
        legend(segs.map((x) => ({ key: x.key, label: x.label, text: x.text }))),
        split
            ? h(
                  "p",
                  { class: `callout${b.fixedPct >= 25 ? " warn" : ""}` },
                  strong(`${fmtTok(b.fixed)} tokens (${fmtPct(b.fixedPct)})`),
                  " go to the system prompt and tool definitions before you type anything, and they are sent again with every request. Fewer loaded tools leaves more room for the conversation.",
              )
            : note("This client does not report a system/tools/conversation split."),
        sparkline(b.series, b.limit, b.compactAtPct),
    );
}

/* ---------- tools: offered vs used ---------- */

function statusOf(r) {
    if (r.deferred) {
        return r.calls > 0
            ? { rank: 1, label: "On demand · used", cls: "good", tip: `Loaded only when the model asks for it; called ${plural(r.calls, "time")}.` }
            : { rank: 0, label: "On demand", cls: "dim", tip: "Loaded only when needed, so it costs nothing until it is used." };
    }
    return r.calls > 0
        ? { rank: 2, label: "Loaded · used", cls: "", tip: `Always in the context window; called ${plural(r.calls, "time")}.` }
        : { rank: 3, label: "Loaded · unused", cls: "warn", tip: `Always in the context window (≈ ${fmtTok(r.tokens)} tokens on every request) but never called in this window.` };
}

const TOOL_VIEWS = [
    { id: "all", label: "All", title: "Every tool the session offers", test: () => true },
    { id: "unused", label: "Never used", title: "Offered but never called in this window", test: (r) => r.calls === 0 },
    { id: "used", label: "Used", title: "Called at least once in this window", test: (r) => r.calls > 0 },
    { id: "loaded", label: "Always loaded", title: "Definitions sent with every request", test: (r) => !r.deferred },
    { id: "deferred", label: "On demand", title: "Loaded only when the model asks for them", test: (r) => r.deferred },
];

const defaultToolSort = (view) => (view === "unused" || view === "loaded" ? { key: "status", dir: "desc" } : { key: "calls", dir: "desc" });

const TOOL_COLS = [
    { key: "name", label: "Tool", cls: "name", render: (r) => code(r.name) },
    { key: "group", label: "Source", cls: "src wide", render: (r) => r.group },
    { key: "status", label: "Status", value: (r) => r.status.rank, render: (r) => badge(r.status.label, r.status.cls, r.status.tip) },
    {
        key: "tokens",
        label: "Tokens/call",
        num: true,
        title: "Estimated size of the tool definition. Only loaded tools are sent with every request.",
        render: (r) => h("span", { class: r.deferred ? "dim" : "", title: r.deferred ? "Not loaded: costs nothing until used" : null }, fmtTok(r.tokens)),
    },
    { key: "calls", label: "Calls", num: true, render: (r) => fmtInt(r.calls) },
    { key: "fails", label: "Fails", num: true, render: (r) => failCell(r.fails) },
    { key: "avgOut", label: "Avg output", num: true, cls: "xwide", title: "Average tokens each result adds to the context", render: (r) => (r.calls ? fmtTok(r.avgOut) : "–") },
    { key: "sessions", label: "Sessions", num: true, cls: "xwide", render: (r) => fmtInt(r.sessions) },
    { key: "last", label: "Last used", num: true, render: (r) => lastUsed(r.last) },
];

const ELSE_COLS = [
    { key: "name", label: "Tool", cls: "name", render: (r) => code(r.name) },
    { key: "calls", label: "Calls", num: true, render: (r) => fmtInt(r.calls) },
    { key: "fails", label: "Fails", num: true, render: (r) => failCell(r.fails) },
    { key: "avgOut", label: "Avg output", num: true, cls: "wide", title: "Average tokens each result adds to the context", render: (r) => (r.calls ? fmtTok(r.avgOut) : "–") },
    { key: "sessions", label: "Sessions", num: true, cls: "wide", render: (r) => fmtInt(r.sessions) },
    { key: "last", label: "Last used", num: true, render: (r) => lastUsed(r.last) },
];

function usedTable(list) {
    return region((paint) =>
        dataTable({
            cols: ELSE_COLS,
            rows: list,
            sort: st.elseSort,
            onSort: (key) => {
                st.elseSort = nextSort(st.elseSort, key, key === "name" ? "asc" : "desc");
                paint();
            },
            limit: st.elseAll ? Infinity : TOOL_LIMIT,
            onMore: () => {
                st.elseAll = true;
                paint();
            },
        }),
    ).el;
}

function groupTile(g, ui) {
    const tone = g.kind !== "mcp" ? "" : !g.enabled ? "off" : g.status === "connected" ? "" : g.status === "failed" ? "bad" : "warn";
    const active = st.group === g.name;
    const status = g.kind === "mcp" ? badge(g.enabled ? g.status || "unknown" : "disabled", tone === "" ? "good" : tone === "off" ? "dim" : tone) : null;
    const usedPct = g.offered ? clamp((g.used / g.offered) * 100, 0, 100) : 0;
    const kids = [
        h("span", { class: "tile-head" }, h("strong", { title: g.name }, g.name), status),
        g.error ? h("span", { class: "tile-error", title: g.error }, shorten(g.error, 100)) : null,
        h("span", { class: "tile-stats" }, g.offered ? `${plural(g.offered, "tool")} · ${fmtInt(g.loaded)} loaded · ${fmtInt(g.deferred)} on demand` : "No tools available"),
        g.offered ? h("span", { class: "bar", role: "img", "aria-label": `${g.used} of ${plural(g.offered, "tool")} used` }, h("span", { class: "bar-fill", style: { width: `${usedPct}%` } })) : null,
        g.offered ? h("span", { class: "tile-foot" }, `${fmtInt(g.used)} used`, g.unusedLoaded ? ` · ${fmtInt(g.unusedLoaded)} loaded but unused ≈ ${fmtTok(g.unusedLoadedTokens)} tokens` : "") : null,
    ];
    if (!g.offered) return h("div", { class: `tile ${tone}`.trim() }, kids);
    return h(
        "button",
        {
            type: "button",
            class: `tile ${tone}`.trim(),
            "aria-pressed": String(active),
            title: active ? "Show every source" : `Show only ${g.name}`,
            onclick: () => {
                st.group = active ? "" : g.name;
                st.toolsAll = false;
                ui.rerender();
            },
        },
        kids,
    );
}

function sortedGroups(groups) {
    const rank = (g) => (g.kind === "builtin" ? 0 : g.kind === "mcp" && (!g.enabled || g.status !== "connected") ? 1 : 2);
    return (groups || []).slice().sort((a, b) => rank(a) - rank(b) || b.offered - a.offered || String(a.name).localeCompare(String(b.name)));
}

function toolTable(all, ui) {
    return region((paint) => {
        const view = TOOL_VIEWS.find((v) => v.id === ui.prefs.toolView) || TOOL_VIEWS[0];
        const q = st.toolSearch.trim().toLowerCase();
        const rows = all
            .filter((r) => (!st.group || r.group === st.group) && view.test(r) && (!q || r.name.toLowerCase().includes(q) || r.group.toLowerCase().includes(q)))
            .sort((a, b) => b.tokens - a.tokens);
        const sort = st.toolSort || defaultToolSort(view.id);
        return dataTable({
            cols: TOOL_COLS,
            rows,
            sort,
            onSort: (key) => {
                st.toolSort = nextSort(sort, key, key === "name" || key === "group" ? "asc" : "desc");
                paint();
            },
            limit: st.toolsAll ? Infinity : TOOL_LIMIT,
            onMore: () => {
                st.toolsAll = true;
                paint();
            },
            emptyText: q ? "No tools match your search." : "No tools in this view.",
        });
    });
}

function toolsCard(data, ui) {
    const tools = data.tools || {};
    const days = windowText(data.windowDays);
    if (!hasInventory(data)) {
        const list = tools.elsewhere || [];
        return sec(ui, "tools", "Tools used", { hint: days }, list.length ? usedTable(list) : empty(`No tool calls recorded in ${days}.`));
    }
    const sum = tools.summary;
    const all = (tools.rows || []).map((r) => ({ ...r, status: statusOf(r) }));
    const groups = sortedGroups(tools.groups);
    if (st.group && !groups.some((g) => g.name === st.group)) st.group = "";
    const base = all.filter((r) => !st.group || r.group === st.group);
    const view = ui.prefs.toolView;
    const items = TOOL_VIEWS.map((v) => ({ id: v.id, label: v.label, title: v.title, count: base.filter(v.test).length }));
    const table = toolTable(all, ui);
    const search = searchBox("Filter tools…", st.toolSearch, (v) => {
        st.toolSearch = v;
        st.toolsAll = false;
        table.paint();
    });
    return sec(
        ui,
        "tools",
        "Tools: offered vs. used",
        { hint: days },
        h(
            "p",
            { class: "lead" },
            "The session offers ",
            strong(plural(sum.offered, "tool")),
            ". ",
            strong(`${fmtInt(sum.loaded)} are loaded`),
            ` into every request (≈ ${fmtTok(sum.loadedTokens)} tokens each time); the other ${fmtInt(sum.deferred)} load on demand and cost nothing until used. `,
            strong(`${fmtInt(sum.used)} were used`),
            ` in ${days}`,
            sum.unusedLoaded ? ["; ", strong(`${fmtInt(sum.unusedLoaded)} loaded tools were never called`), `, about ${fmtTok(sum.unusedLoadedTokens)} tokens paid on every request for nothing.`] : ".",
        ),
        h("div", { class: "tiles" }, groups.map((g) => groupTile(g, ui))),
        h(
            "div",
            { class: "toolbar" },
            chips(
                items,
                view,
                (id) => {
                    st.toolSort = null;
                    st.toolsAll = false;
                    ui.setPref("toolView", id);
                },
                "Tool filter",
            ),
            h("div", { class: "toolbar-right" }, search),
        ),
        table.el,
    );
}

function elsewhereCard(data, ui) {
    if (!hasInventory(data)) return null;
    const list = (data.tools && data.tools.elsewhere) || [];
    if (!list.length) return null;
    return sec(
        ui,
        "tools-else",
        "Used but not in the current toolset",
        { hint: plural(list.length, "tool"), fold: true },
        note(`Called in this window, but not offered by ${inventoryFrom(data)}. Typically a tool from an MCP server or session that is no longer enabled, or one that was renamed.`),
        usedTable(list),
    );
}

/* ---------- skills and sub-agents ---------- */

const SKILL_VIEWS = [
    { id: "all", label: "All", test: () => true },
    { id: "used", label: "Used", test: (r) => r.uses > 0 },
    { id: "unused", label: "Never used", test: (r) => r.enabled && r.uses === 0 },
    { id: "off", label: "Disabled", test: (r) => !r.enabled },
];

function skillsCard(data, ui) {
    const sk = data.skills || {};
    const sum = sk.summary || {};
    const days = windowText(data.windowDays);
    const rows = (sk.rows || []).slice().sort((a, b) => b.tokens - a.tokens);
    if (!rows.length) return sec(ui, "skills", "Skills", { hint: days }, empty(`No skills found in ${inventoryFrom(data)}.`));
    if (st.skillView !== "all" && !SKILL_VIEWS.some((v) => v.id === st.skillView && rows.some(v.test))) st.skillView = "all";
    const view = SKILL_VIEWS.find((v) => v.id === st.skillView) || SKILL_VIEWS[0];
    const items = SKILL_VIEWS.filter((v) => v.id === "all" || rows.some(v.test)).map((v) => ({ id: v.id, label: v.label, count: rows.filter(v.test).length }));
    const cols = [
        { key: "name", label: "Skill", cls: "name", render: (r) => code(r.name) },
        { key: "source", label: "Source", cls: "wide", render: (r) => srcLabel(r.source) },
        { key: "tokens", label: "Listing tokens", num: true, title: "Size of this skill's entry in the list every request carries", render: (r) => (r.enabled ? fmtTok(r.tokens) : "off") },
        { key: "uses", label: "Uses", num: true, render: (r) => fmtInt(r.uses) },
        { key: "userInvoked", label: "By you", num: true, title: "Times you invoked it yourself", render: (r) => fmtInt(r.userInvoked) },
        { key: "sessions", label: "Sessions", num: true, cls: "wide", render: (r) => fmtInt(r.sessions) },
        { key: "last", label: "Last used", num: true, render: (r) => lastUsed(r.last) },
    ];
    const table = region((paint) =>
        dataTable({
            cols,
            rows: rows.filter(view.test),
            sort: st.skillSort,
            onSort: (key) => {
                st.skillSort = nextSort(st.skillSort, key, key === "name" || key === "source" ? "asc" : "desc");
                paint();
            },
            limit: st.skillsAll ? Infinity : SKILL_LIMIT,
            onMore: () => {
                st.skillsAll = true;
                paint();
            },
            rowProps: (r) => (r.enabled ? null : { class: "off" }),
        }),
    );
    const gone = sk.elsewhere || [];
    return sec(
        ui,
        "skills",
        "Skills",
        { hint: days },
        h(
            "p",
            { class: "lead" },
            strong(`${fmtInt(sum.enabled)} of ${plural(sum.total, "skill")}`),
            ` are enabled and listed to the model on every request (≈ ${fmtTok(sum.listingTokens)} tokens). `,
            strong(`${fmtInt(sum.used)} used`),
            ` in ${days}; the ${fmtInt(sum.unused)} unused ones account for ≈ ${fmtTok(sum.unusedTokens)} tokens.`,
        ),
        items.length > 2
            ? chips(
                  items,
                  st.skillView,
                  (id) => {
                      st.skillView = id;
                      st.skillsAll = false;
                      ui.rerender();
                  },
                  "Skill filter",
              )
            : null,
        table.el,
        gone.length ? note(`Also used but no longer installed: ${gone.map((x) => x.name).join(", ")}.`) : null,
    );
}

function agentsCard(data, ui) {
    const ag = data.agents || {};
    const sum = ag.summary || {};
    const rows = ag.rows || [];
    const days = windowText(data.windowDays);
    if (!rows.length) return sec(ui, "subagents", "Sub-agents", { hint: days, fold: true }, empty(`No agents found in ${inventoryFrom(data)}.`));
    const cols = [
        { key: "name", label: "Agent", cls: "name", render: (r) => code(r.name) },
        { key: "source", label: "Source", cls: "wide", render: (r) => srcLabel(r.source) },
        { key: "model", label: "Model", render: (r) => r.model || "default" },
        { key: "toolsN", label: "Tools", num: true, cls: "wide", title: "Tools this agent can use", render: (r) => fmtInt(r.toolsN) },
        { key: "runs", label: "Runs", num: true, render: (r) => fmtInt(r.runs) },
        { key: "failed", label: "Failed", num: true, render: (r) => failCell(r.failed) },
        { key: "avgMs", label: "Avg time", num: true, render: (r) => (r.runs ? fmtDur(r.avgMs) : "–") },
        { key: "avgTokens", label: "Avg tokens", num: true, cls: "wide", render: (r) => (r.runs ? fmtTok(r.avgTokens) : "–") },
        { key: "last", label: "Last run", num: true, render: (r) => lastUsed(r.last) },
    ];
    const table = region((paint) =>
        dataTable({
            cols,
            rows,
            sort: st.agentSort,
            onSort: (key) => {
                st.agentSort = nextSort(st.agentSort, key, key === "name" || key === "source" || key === "model" ? "asc" : "desc");
                paint();
            },
        }),
    );
    return sec(
        ui,
        "subagents",
        "Sub-agents",
        { hint: days, fold: true },
        h(
            "p",
            { class: "lead" },
            sum.runs ? `${plural(sum.runs, "sub-agent run")} in ${days}.` : `No sub-agents ran in ${days}.`,
            sum.custom ? ` You have ${plural(sum.custom, "custom agent")}${sum.customUnused === sum.custom ? ", none of which has run" : `; ${fmtInt(sum.customUnused)} never ran`}.` : "",
            sum.taskTokens ? ` The task tool that launches them adds ≈ ${fmtTok(sum.taskTokens)} tokens to every request.` : "",
        ),
        table.el,
    );
}

/* ---------- what fills the context ---------- */

function hogsCard(data, ui) {
    const hg = data.hogs || {};
    const rows = hg.byOutput || [];
    const days = windowText(data.windowDays);
    if (!rows.length) return sec(ui, "hogs", "What fills the context", { hint: days }, empty(`No tool results recorded in ${days}.`));
    const scoped = data.scope && data.scope.kind === "session";
    const top = rows.reduce((a, r) => (r.outTokens > a.outTokens ? r : a), rows[0]);
    const cols = [
        { key: "name", label: "Tool", cls: "name", render: (r) => code(r.name) },
        {
            key: "share",
            label: "Share of output",
            cls: "bar-col",
            render: (r) => h("span", { class: "bar-cell" }, h("span", { class: "bar", role: "img", "aria-label": fmtPct(r.share, 1) }, h("span", { class: "bar-fill", style: { width: `${clamp(r.share, 0, 100)}%` } })), h("span", { class: "bar-num" }, fmtPct(r.share, 1))),
        },
        { key: "outTokens", label: "Output tokens", num: true, render: (r) => fmtTok(r.outTokens) },
        { key: "calls", label: "Calls", num: true, render: (r) => fmtInt(r.calls) },
        { key: "avgOut", label: "Avg", num: true, title: "Average tokens per result", render: (r) => fmtTok(r.avgOut) },
        { key: "maxOut", label: "Largest", num: true, cls: "wide", title: "Largest single result", render: (r) => fmtTok(r.maxOut) },
    ];
    const table = region((paint) =>
        dataTable({
            cols,
            rows,
            sort: st.hogSort,
            onSort: (key) => {
                st.hogSort = nextSort(st.hogSort, key, key === "name" ? "asc" : "desc");
                paint();
            },
        }),
    );
    const biggest = hg.biggest || [];
    return sec(
        ui,
        "hogs",
        "What fills the context",
        { hint: days },
        h("p", { class: "lead" }, "Tool results added ", strong(`${fmtTok(hg.outTotal)} tokens`), ` to conversations in ${days}. `, code(top.name), ` alone produced ${fmtPct(top.share, 1)}. Results stay in the context until it is compacted.`),
        table.el,
        biggest.length
            ? h(
                  "div",
                  { class: "dblock" },
                  h("h3", null, "Largest single results"),
                  h(
                      "ol",
                      { class: "plain biggest" },
                      biggest.map((b) =>
                          h(
                              "li",
                              null,
                              code(b.tool),
                              ` ${fmtTok(b.tokens)} tokens · `,
                              scoped ? shorten(b.title || "Untitled", 60) : h("button", { type: "button", class: "link-btn", title: "Analyse this session", onclick: () => ui.analyse(b.session, b.title || "Untitled") }, shorten(b.title || "Untitled", 60)),
                              " · ",
                              timeEl(b.ts, "ago"),
                          ),
                      ),
                  ),
              )
            : null,
    );
}

/* ---------- cost ---------- */

function dailyChart(daily) {
    if (daily.length < 3 || !daily.some((d) => d.aiu > 0)) return null;
    const W = 600;
    const H = 120;
    const n = daily.length;
    const max = Math.max(...daily.map((d) => d.aiu), 0.0001);
    const step = W / n;
    const bw = Math.max(1, step * 0.76);
    const peak = daily.reduce((a, d) => (d.aiu > a.aiu ? d : a), daily[0]);
    const bars = daily.map((d, i) => {
        const x = i * step + (step - bw) / 2;
        const bh = (d.aiu / max) * (H - 4);
        const ch = (Math.min(d.coldAiu, d.aiu) / max) * (H - 4);
        const tip = `${fmtDay(d.day)}: ${fmtAiu(d.aiu)} AIU · ${plural(d.calls, "call")} · ${plural(d.userMsgs, "message")}${d.coldAiu >= 1 ? ` · ≈ ${fmtAiu(d.coldAiu)} AIU from cold caches` : ""}`;
        return s(
            "g",
            { class: "day" },
            s("title", null, tip),
            s("rect", { class: "hit", x: i * step, y: 0, width: step, height: H }),
            bh > 0 ? s("rect", { class: "bar", x, y: H - bh, width: bw, height: Math.max(bh, 1) }) : null,
            ch > 0 ? s("rect", { class: "bar-cold", x, y: H - ch, width: bw, height: Math.max(ch, 1) }) : null,
        );
    });
    return h(
        "div",
        { class: "chart" },
        h("h3", null, "AIU per day"),
        s("svg", { class: "daily", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", role: "img", "aria-label": `AIU per day; the peak was ${fmtDay(peak.day)} with ${fmtAiu(peak.aiu)} AIU` }, bars),
        h("div", { class: "axis" }, h("span", null, fmtDay(daily[0].day)), h("span", null, `Peak: ${fmtDay(peak.day)} · ${fmtAiu(peak.aiu)} AIU`), h("span", null, fmtDay(daily[n - 1].day))),
        legend([
            { key: "daily", label: "AIU per day" },
            { key: "cold", label: "of which cold-cache rewrites (upper bound)" },
        ]),
    );
}

function breakdown(title, label, rows) {
    if (!rows || !rows.length) return null;
    return h(
        "div",
        null,
        h("h3", null, title),
        dataTable({
            cols: [
                { key: "key", label, render: (r) => r.key || "unknown" },
                { key: "calls", label: "Calls", num: true, render: (r) => fmtInt(r.calls) },
                { key: "aiu", label: "AIU", num: true, render: (r) => fmtAiu(r.aiu) },
                { key: "perCall", label: "AIU/call", num: true, render: (r) => fmtAiu(r.perCall) },
            ],
            rows,
        }),
    );
}

function costCard(data, ui) {
    const c = data.cost || {};
    const days = windowText(data.windowDays);
    if (!c.calls) return sec(ui, "cost", "Where the AIU go", { hint: days }, empty(`No model calls recorded in ${days}.`));
    const kinds = c.kinds || [];
    const segs = kinds.map((k) => ({ key: k.key, label: k.label, value: k.aiu, text: `${fmtAiu(k.aiu)} AIU · ${fmtPct(k.share, 1)}` }));
    const cold = c.cold || {};
    const td = c.toolDef || {};
    return sec(
        ui,
        "cost",
        "Where the AIU go",
        { hint: `${fmtAiu(c.totalAiu)} AIU in ${days}` },
        h("p", { class: "lead" }, strong(`${fmtAiu(c.totalAiu)} AIU`), ` over ${plural(c.calls, "model call")}: about `, strong(`${fmtAiu(c.aiuPerUserMsg)} AIU per message`), ` you sent (${plural(c.userMsgs, "message")}).`),
        stackBar(segs),
        legend(segs.map((x) => ({ key: x.key, label: x.label, text: x.text }))),
        dataTable({
            cols: [
                { key: "label", label: "Kind", render: (k) => h("span", { class: "kind" }, h("span", { class: "swatch", "data-k": k.key }), k.label) },
                { key: "tokens", label: "Tokens", num: true, render: (k) => fmtTok(k.tokens) },
                { key: "ratePerM", label: "Rate", num: true, title: "AIU per million tokens", render: (k) => `${fmtInt(k.ratePerM)} / M` },
                { key: "aiu", label: "AIU", num: true, render: (k) => fmtAiu(k.aiu) },
                { key: "share", label: "Share", num: true, render: (k) => fmtPct(k.share, 1) },
            ],
            rows: kinds,
        }),
        cold.calls
            ? h(
                  "p",
                  { class: `callout${cold.sharePct >= 10 ? " warn" : ""}` },
                  strong(`${plural(cold.calls, "call")} re-wrote a cold cache`),
                  `, worth up to ≈ ${fmtAiu(cold.excessAiu)} AIU (${fmtPct(cold.sharePct, 1)} of the total). That is an upper bound: the prompt cache expires after about 5 minutes without activity, so resuming a large session after a break pays the cache-write price for the whole context again${cold.idleCalls ? ` (${fmtInt(cold.idleCalls)} of these followed a longer gap)` : ""}.`,
              )
            : null,
        td.aiu ? h("p", { class: "callout" }, strong(`Tool definitions ≈ ${fmtAiu(td.aiu)} AIU (${fmtPct(td.sharePct, 1)})`), `: about ${fmtTok(td.avgTokens)} tokens of tool schemas ride along with every call.`) : null,
        dailyChart(c.daily || []),
        h("div", { class: "two-col" }, breakdown("By model", "Model", c.byModel), breakdown("By reasoning effort", "Effort", c.byEffort)),
    );
}

/* ---------- approvals, sessions, notes ---------- */

function approvalsCard(data, ui) {
    const ap = data.approvals || {};
    const rows = ap.kinds || [];
    const days = windowText(data.windowDays);
    if (!ap.total) return sec(ui, "approvals", "Permission prompts", { hint: days, fold: true }, empty(`No permission prompts recorded in ${days}.`));
    return sec(
        ui,
        "approvals",
        "Permission prompts",
        { hint: days, fold: true },
        h("p", { class: "lead" }, strong(plural(ap.total, "prompt")), `; `, strong(`${fmtInt(ap.slow)} waited 2 s or more`), ` on you, which left agents idle for about ${fmtDur(ap.slowMs)} in total.`),
        dataTable({
            cols: [
                { key: "kind", label: "Kind", render: (r) => APPROVAL[r.kind] || r.kind },
                { key: "total", label: "Prompts", num: true, render: (r) => fmtInt(r.total) },
                { key: "slow", label: "Slow (≥ 2 s)", num: true, render: (r) => fmtInt(r.slow) },
                { key: "slowMs", label: "Time waiting", num: true, render: (r) => (r.slowMs ? fmtDur(r.slowMs) : "–") },
                { key: "denied", label: "Denied", num: true, render: (r) => fmtInt(r.denied) },
            ],
            rows,
        }),
    );
}

function sessionsCard(data, ui) {
    if (data.scope && data.scope.kind === "session") return null;
    const rows = data.sessions || [];
    if (!rows.length) return null;
    const cols = [
        { key: "title", label: "Session", cls: "name", render: (r) => h("button", { type: "button", class: "link-btn", title: `${r.title || "Untitled"}: analyse this session`, onclick: () => ui.analyse(r.id, r.title || "Untitled") }, shorten(r.title || "Untitled", 70)) },
        { key: "last", label: "Last active", num: true, cls: "wide", render: (r) => timeEl(r.last, "ago") },
        { key: "aiu", label: "AIU", num: true, render: (r) => fmtAiu(r.aiu) },
        { key: "calls", label: "Calls", num: true, cls: "xwide", render: (r) => fmtInt(r.calls) },
        { key: "userMsgs", label: "Messages", num: true, cls: "xwide", render: (r) => fmtInt(r.userMsgs) },
        { key: "coldAiu", label: "Cold-cache AIU", num: true, title: "Upper bound spent re-writing an expired cache", render: (r) => (r.coldAiu >= 1 ? `≈ ${fmtAiu(r.coldAiu)}` : "–") },
        { key: "cacheHitPct", label: "Cache hit", num: true, render: (r) => fmtPct(r.cacheHitPct) },
        { key: "peakPct", label: "Peak context", num: true, title: "Fullest the context window got", render: (r) => h("span", { class: r.peakPct >= 80 ? "bad-text" : r.peakPct >= 60 ? "warn-text" : "" }, fmtPct(r.peakPct)) },
        { key: "compactions", label: "Compactions", num: true, cls: "xwide", render: (r) => fmtInt(r.compactions) },
        { key: "slowApprovals", label: "Slow approvals", num: true, cls: "xwide", render: (r) => fmtInt(r.slowApprovals) },
        { key: "errors", label: "Errors", num: true, render: (r) => failCell(r.errors) },
    ];
    const table = region((paint) =>
        dataTable({
            cols,
            rows,
            sort: st.sessionSort,
            onSort: (key) => {
                st.sessionSort = nextSort(st.sessionSort, key, key === "title" ? "asc" : "desc");
                paint();
            },
            limit: st.sessionsAll ? Infinity : SESSION_LIMIT,
            onMore: () => {
                st.sessionsAll = true;
                paint();
            },
        }),
    );
    return sec(ui, "sessions", "Biggest sessions", { hint: `top ${rows.length} by AIU · pick one to drill in` }, table.el);
}

function footnote(data) {
    const t = (data.tools && data.tools.summary) || {};
    const dg = data.diagnostics || {};
    const host = data.host || {};
    const how = h(
        "details",
        { class: "how" },
        h("summary", null, "How this is computed"),
        h(
            "ul",
            { class: "plain" },
            h("li", null, "Usage and cost come from Copilot's local usage database and each session's event log on this computer. Prompts, commands and tool arguments are never shown here."),
            h("li", null, "AIU are token counts multiplied by the rates recorded with each call. A cache write costs 25× a cache read, which is why long idle gaps are expensive."),
            h(
                "li",
                null,
                host.source === "snapshot"
                    ? `The offered toolset (tools, skills, agents, MCP servers) is a snapshot saved when this dashboard was last opened from a Copilot session${host.title ? ` (“${shorten(host.title, 50)}”)` : ""}. Usage counts cover every session in the window.`
                    : `The offered toolset (tools, skills, agents, MCP servers) is read from the session that opened this dashboard${host.title ? ` (“${shorten(host.title, 50)}”)` : ""}. Usage counts cover every session in the window.`,
            ),
            h(
                "li",
                null,
                t.calibrated
                    ? `Per-tool token sizes are estimated from each definition's length, then calibrated so the loaded tools add up to the ${fmtTok(t.exactToolTokens)} the model reports (≈ ${Number(t.charsPerToken).toFixed(1)} characters per token).`
                    : "Per-tool token sizes are estimated from each definition's length at about 3 characters per token; they could not be calibrated against the model's own count.",
            ),
            h("li", null, "The cold-cache figure is an upper bound: it assumes every call that re-wrote most of the prompt could have been avoided."),
            h("li", null, `Read ${fmtInt(dg.indexedFiles)} session logs${dg.unknownLines ? `, skipped ${fmtInt(dg.unknownLines)} unrecognised events` : ""}${dg.badJsonLines ? `, ${fmtInt(dg.badJsonLines)} unreadable lines` : ""}${dg.errors ? `, ${plural(dg.errors, "read error")}` : ""}.`),
        ),
    );
    how.open = st.howOpen;
    how.addEventListener("toggle", () => {
        st.howOpen = how.open;
    });
    return how;
}

/** Builds one section; a bug in it shows as a small error banner instead of blanking the whole tab. */
function part(name, build) {
    try {
        return build();
    } catch (e) {
        console.error(`ai-ops: could not build "${name}"`, e);
        return banner("bad", `Could not show “${name}”: ${e && e.message ? e.message : String(e)}`);
    }
}

/** Returns false when the repaint was skipped because the user is selecting text; `force` is for user-driven repaints. */
export function renderContext(root, data, ui, force = false) {
    if (!force && root.childNodes.length && selecting(root)) return false;
    fill(
        root,
        part("notices", () => banners(data, ui)),
        part("summary", () => kpiStrip(data)),
        part("suggestions", () => recsCard(data, ui)),
        part("context budget", () => budgetCard(data, ui)),
        part("tools", () => toolsCard(data, ui)),
        part("other tools", () => elsewhereCard(data, ui)),
        part("skills", () => skillsCard(data, ui)),
        part("sub-agents", () => agentsCard(data, ui)),
        part("output size", () => hogsCard(data, ui)),
        part("cost", () => costCard(data, ui)),
        part("approvals", () => approvalsCard(data, ui)),
        part("sessions", () => sessionsCard(data, ui)),
        part("notes", () => footnote(data)),
    );
    return true;
}
