// AI ops shell: tabs, polling, saved preferences and connection status. Each tab draws itself.

import { h, fill, debounce, rel, tickTimes, captureFocus, restoreFocus } from "./dom.js";
import { empty, banner } from "./widgets.js";
import { renderAgents, refreshExpanded } from "./agents.js";
import { renderContext } from "./context.js";

const TABS = ["agents", "context"];
const DAYS = [0, 1, 7, 30, 90];
const DEFAULTS = { tab: "agents", days: 30, filter: "live", toolView: "all", showInternal: false, collapsed: {} };
const AGENTS_MS = { active: 3000, background: 8000, hidden: 20000 };
const CONTEXT_MS = { active: 15000, background: 60000, partial: 1500 };
const REPAINT_AGENTS_MS = 30000; // runtime uptime, CPU and memory change without changing the signature
const DOWN_NOTICE_MS = 30000;
// Values that change on every request without meaning anything; leaving them out lets us skip no-op repaints.
const VOLATILE = new Set(["at", "quietMs", "uptimeSec", "cpu", "rssMb", "sinceMs"]);

const $ = (id) => document.getElementById(id);
const el = {
    tabs: [...document.querySelectorAll(".tab")],
    panel: { agents: $("panel-agents"), context: $("panel-context") },
    badge: { agents: $("badge-agents"), context: $("badge-context") },
    winWrap: $("win-wrap"),
    win: $("win"),
    live: $("live"),
    liveText: $("live-text"),
    liveAge: $("live-age"),
    refresh: $("refresh"),
    main: $("main"),
    announce: $("announce"),
};

function normalizePrefs(raw) {
    const p = { ...DEFAULTS, collapsed: {} };
    if (!raw || typeof raw !== "object") return p;
    if (TABS.includes(raw.tab)) p.tab = raw.tab;
    if (DAYS.includes(raw.days)) p.days = raw.days;
    if (typeof raw.filter === "string") p.filter = raw.filter;
    if (typeof raw.toolView === "string") p.toolView = raw.toolView;
    p.showInternal = raw.showInternal === true;
    if (raw.collapsed && typeof raw.collapsed === "object" && !Array.isArray(raw.collapsed)) {
        for (const [k, v] of Object.entries(raw.collapsed)) if (typeof v === "boolean") p.collapsed[k] = v;
    }
    return p;
}

let prefs = normalizePrefs(null);

const state = {
    tab: "agents",
    agents: null,
    agentsSig: "",
    agentsOkAt: 0,
    agentsPaintedAt: 0,
    context: null,
    contextKey: "",
    contextSig: "",
    contextPartial: false,
    scope: null,
    highRecs: 0,
    dirty: { agents: false, context: false },
    failStreak: 0,
    everOk: false,
    downSince: 0,
};

const describe = (e) => (e && e.name === "TimeoutError" ? "the extension took too long to answer" : e && e.message ? e.message : "unknown error");
const timeout = (ms) => (typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);
const sig = (data) => JSON.stringify(data, (k, v) => (VOLATILE.has(k) ? undefined : v));
const ctxKey = () => `${prefs.days}|${state.scope ? state.scope.id : ""}`;

/** A refused or failed call carries its status code, so callers can tell "the extension said no" from "no answer". */
const failure = (message, status) => Object.assign(new Error(message), { status });

/** Relative URLs on purpose: the page lives under a secret path prefix. */
async function api(path, timeoutMs = 8000) {
    const res = await fetch(`api/${path}`, { cache: "no-store", signal: timeout(timeoutMs) });
    if (!res.ok) throw failure(`HTTP ${res.status}`, res.status);
    return res.json();
}

/** The extension answers a refusal with a status code and { error: "…" }; that text is what gets thrown. */
async function post(path, body, timeoutMs = 30000) {
    const res = await fetch(`api/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store", signal: timeout(timeoutMs) });
    let data = null;
    try {
        data = await res.json();
    } catch {
        // No JSON in the body: the status alone is reported below.
    }
    if (!res.ok) throw failure((data && data.error) || `HTTP ${res.status}`, res.status);
    return data;
}

/* ---------- notices ---------- */

const noticeBox = h("div", { class: "notices" });
el.main.before(noticeBox);
const notices = new Map();
const dismissed = new Set();

function notify(key, kind, text, { dismissible = false } = {}) {
    const old = notices.get(key);
    if (!text) {
        if (old) {
            old.remove();
            notices.delete(key);
        }
        return;
    }
    if (dismissed.has(key + text)) return;
    if (old && old.dataset.kind === kind && old.dataset.text === text) return;
    const close = () => {
        dismissed.add(key + text);
        notify(key, kind, "");
    };
    const node = banner(kind, h("span", { class: "banner-text" }, text), dismissible ? h("button", { type: "button", class: "mini-btn", onclick: close }, "Dismiss") : null);
    node.dataset.kind = kind;
    node.dataset.text = text;
    if (old) old.replaceWith(node);
    else noticeBox.append(node);
    notices.set(key, node);
}

/** Runs a render; a bug in it becomes a notice instead of killing the polling loop. Returns null on error. */
function guard(label, fn) {
    try {
        return fn();
    } catch (e) {
        console.error(`ai-ops: could not draw ${label}`, e);
        notify("js", "bad", `Could not draw ${label}: ${describe(e)}`, { dismissible: true });
        return null;
    }
}

window.addEventListener("error", (e) => {
    if (/ResizeObserver/.test(e.message || "")) return;
    notify("js", "bad", `Something went wrong in the dashboard: ${e.message || "unknown error"}`, { dismissible: true });
});
window.addEventListener("unhandledrejection", (e) => {
    notify("js", "bad", `Something went wrong in the dashboard: ${describe(e.reason)}`, { dismissible: true });
});

/* ---------- preferences ---------- */

const pendingPrefs = new Set();

async function flushPrefs() {
    if (!pendingPrefs.size) return;
    const keys = [...pendingPrefs];
    pendingPrefs.clear();
    const patch = Object.fromEntries(keys.map((k) => [k, prefs[k]]));
    try {
        // Only what changed is sent, so a failed load can never overwrite saved choices with defaults.
        const res = await fetch("api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch), signal: timeout(5000) });
        await res.arrayBuffer(); // an unread body keeps the request pending until the browser garbage-collects (and aborts) it
        if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
    } catch {
        keys.forEach((k) => pendingPrefs.add(k)); // retried after the next successful poll
    }
}

const saveSoon = debounce(flushPrefs, 400);

function queuePref(key) {
    pendingPrefs.add(key);
    saveSoon();
}

function setPref(key, value, { repaint = true } = {}) {
    if (!(key in DEFAULTS) || key === "collapsed" || prefs[key] === value) return;
    prefs = { ...prefs, [key]: value };
    queuePref(key);
    if (key === "days") {
        el.win.value = String(value);
        requestContext();
    } else if (repaint) rerender();
}

/** Persist only; the card already toggled itself. Must not rely on `this`: cards receive it as a bare callback. */
function togglePanel(id, collapsedNow) {
    prefs = { ...prefs, collapsed: { ...prefs.collapsed, [id]: !!collapsedNow } };
    queuePref("collapsed");
}

/* ---------- keeping a switch where it was clicked ---------- */

// A change repaints the tab several times, and what sits above the switch can grow or shrink in between
// (a suggestion that no longer applies, a longer message). Held switches (data-focus keys) stay put on screen.
const held = new Set();

/** Notes where the first held switch is; the returned function scrolls the page so it is back at that height. */
function holdAnchor(root) {
    for (const key of held) {
        const find = () => root.querySelector(`[data-focus="${CSS.escape(key)}"]`);
        const node = find();
        if (!node) continue;
        const top = node.getBoundingClientRect().top;
        return () => {
            const now = find();
            const shift = now ? now.getBoundingClientRect().top - top : 0;
            if (Math.abs(shift) >= 1) window.scrollBy(0, shift);
        };
    }
    return null;
}

const hold = (key) => held.add(key);
const release = (key) => held.delete(key);

/** For screen readers only: repainting replaces the controls, so nothing else says that a change went through. */
function announce(text) {
    el.announce.textContent = "";
    setTimeout(() => {
        el.announce.textContent = text;
    }, 60);
}

/* ---------- painting ---------- */

function paintAgents(force = false) {
    const root = el.panel.agents;
    const saved = captureFocus(root);
    let ok = guard("the agents list", () => renderAgents(root, state.agents, ui));
    if (ok === false && force) {
        // The user was selecting text in the list; an explicit action wins.
        getSelection()?.removeAllRanges();
        ok = guard("the agents list", () => renderAgents(root, state.agents, ui));
    }
    restoreFocus(root, saved);
    if (ok) {
        state.dirty.agents = false;
        state.agentsPaintedAt = Date.now();
        tickTimes(root);
    } else state.dirty.agents = true;
    return !!ok;
}

function paintContext(force = false) {
    const root = el.panel.context;
    const saved = captureFocus(root);
    const anchor = holdAnchor(root);
    const ok = guard("the usage report", () => renderContext(root, state.context, ui, force));
    restoreFocus(root, saved);
    if (anchor) anchor();
    if (ok) {
        state.dirty.context = false;
        tickTimes(root);
    } else state.dirty.context = true;
    return !!ok;
}

function paint(name, force = false) {
    if (name === "agents") return state.agents ? paintAgents(force) : true;
    return state.context ? paintContext(force) : true;
}

/** Repaints the visible tab now and flags the other one for when it is shown. */
function rerender() {
    const other = state.tab === "agents" ? "context" : "agents";
    if (state[other]) state.dirty[other] = true;
    paint(state.tab, true);
}

function syncStale() {
    const stale = !!state.context && state.contextKey !== ctxKey();
    el.panel.context.classList.toggle("stale", stale);
    if (stale) el.panel.context.setAttribute("aria-busy", "true");
    else el.panel.context.removeAttribute("aria-busy");
}

function setBadge(which, n, suffix) {
    const b = el.badge[which];
    const text = n > 0 ? String(n) : "";
    if (b.dataset.n === text) return;
    b.dataset.n = text;
    b.hidden = !text;
    if (text) b.replaceChildren(text, h("span", { class: "sr" }, suffix));
    else b.replaceChildren();
}

function updateBadges() {
    const attention = ((state.agents && state.agents.sessions) || []).filter((s) => s.attention && (prefs.showInternal || s.kind !== "internal")).length;
    setBadge("agents", attention, " need attention");
    setBadge("context", state.highRecs, " high-priority suggestions");
    document.title = attention ? `(${attention}) AI ops` : "AI ops";
}

/* ---------- polling ---------- */

async function pollAgents() {
    let data;
    try {
        data = await api("agents", 8000);
    } catch {
        state.failStreak++;
        if (!state.agents) fill(el.panel.agents, empty("Waiting for the AI ops extension… retrying."));
        updateLive();
        return;
    }
    state.failStreak = 0;
    state.everOk = true;
    state.agentsOkAt = Date.now();
    if (pendingPrefs.size) saveSoon();
    const signature = sig(data);
    const changed = signature !== state.agentsSig || Date.now() - state.agentsPaintedAt > REPAINT_AGENTS_MS;
    state.agents = data;
    state.agentsSig = signature;
    updateBadges();
    if (changed) state.dirty.agents = true;
    if (state.tab === "agents") {
        if (state.dirty.agents) paintAgents(false);
        guard("the session details", () => refreshExpanded(ui));
    }
    updateLive();
}

async function pollContext() {
    const key = ctxKey();
    const scope = state.scope;
    let data;
    try {
        data = await api(`context?days=${prefs.days}${scope ? `&session=${encodeURIComponent(scope.id)}` : ""}`, 20000);
    } catch (e) {
        if (key !== ctxKey()) return false;
        notify("ctx", "warn", `Could not refresh the usage report: ${describe(e)}. ${state.context ? "Showing the last report." : "Retrying…"}`);
        if (!state.context) fill(el.panel.context, empty("The usage report is not available yet. Retrying…"));
        return false;
    }
    if (key !== ctxKey()) {
        // The window or session changed while this was in flight.
        jobs.context.last = 0;
        return false;
    }
    notify("ctx", "warn", "");
    const signature = sig(data);
    const keyChanged = state.contextKey !== key;
    state.context = data;
    state.contextKey = key;
    state.contextPartial = !!(data.index && data.index.partial);
    if (keyChanged || signature !== state.contextSig) state.dirty.context = true;
    state.contextSig = signature;
    if (!scope) state.highRecs = (data.recs || []).filter((r) => r.severity === "high").length;
    updateBadges();
    syncStale();
    if (state.dirty.context && state.tab === "context") paintContext(keyChanged);
    return true;
}

const jobs = {
    agents: { last: 0, busy: false, every: () => (state.tab === "agents" ? AGENTS_MS.active : AGENTS_MS.background), run: pollAgents },
    context: { last: 0, busy: false, every: () => (state.contextPartial ? CONTEXT_MS.partial : state.tab === "context" ? CONTEXT_MS.active : CONTEXT_MS.background), run: pollContext },
};

// A standalone page lives in an ordinary browser tab, often in the background: it keeps the title badge current.
const standalone = () => !!(state.agents && state.agents.live && state.agents.live.standalone);

function runJob(j) {
    if (j.running) return j.running;
    j.busy = true;
    j.last = Date.now();
    j.running = j.run().finally(() => {
        j.busy = false;
        j.running = null;
    });
    return j.running;
}

function tick() {
    const now = Date.now();
    for (const [name, j] of Object.entries(jobs)) {
        // A hidden page still loads once, so it is ready when shown, then stops polling.
        const away = document.hidden && !!state[name];
        if (away && !(name === "agents" && standalone())) continue;
        if (j.busy || now - j.last < (away ? AGENTS_MS.hidden : j.every())) continue;
        runJob(j);
    }
}

function requestContext() {
    syncStale();
    jobs.context.last = 0;
    tick();
}

/** Fetches a report that postdates a change (one already in flight may predate it, so it is waited out first); resolves to whether it arrived. */
async function refreshContext() {
    if (jobs.context.running) await jobs.context.running.catch(() => {});
    return runJob(jobs.context);
}

/* ---------- connection indicator ---------- */

function updateLive() {
    const down = state.failStreak >= 2 || (!state.everOk && state.failStreak >= 1);
    const mode = down ? "down" : state.everOk ? "live" : "connecting";
    if (el.live.dataset.state !== mode) {
        el.live.dataset.state = mode;
        document.body.dataset.conn = mode;
        el.liveText.textContent = mode === "live" ? "Live" : mode === "down" ? "Disconnected – retrying…" : "Connecting…";
    }
    el.liveAge.textContent = mode === "live" && state.agentsOkAt ? `· updated ${rel(state.agentsOkAt)}` : "";
    if (mode !== "down") state.downSince = 0;
    else if (!state.downSince) state.downSince = Date.now();
    const lost = mode === "down" && Date.now() - state.downSince > DOWN_NOTICE_MS;
    notify("conn", "warn", lost ? "Lost contact with the AI ops extension. If extensions were reloaded, close this panel and open the AI ops canvas again." : "");
}

/* ---------- tabs ---------- */

function syncHash() {
    if (location.hash === `#${state.tab}`) return;
    try {
        history.replaceState(null, "", `#${state.tab}`);
    } catch {
        // Some embedding frames forbid it; the hash is only a convenience.
    }
}

function selectTab(name, { focus = false, persist = true } = {}) {
    if (!TABS.includes(name)) return;
    const changed = state.tab !== name;
    state.tab = name;
    for (const t of el.tabs) {
        const on = t.dataset.tab === name;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        if (on && focus) t.focus();
    }
    for (const k of TABS) el.panel[k].hidden = k !== name;
    el.winWrap.hidden = name !== "context";
    syncHash();
    if (changed && persist) setPref("tab", name, { repaint: false });
    if (state.dirty[name]) paint(name, true);
    tickTimes(el.panel[name]);
    tick();
}

el.tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => selectTab(tab.dataset.tab));
    tab.addEventListener("keydown", (e) => {
        const n = el.tabs.length;
        const to = e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
        if (to < 0) return;
        e.preventDefault();
        selectTab(el.tabs[to].dataset.tab, { focus: true });
    });
});

window.addEventListener("hashchange", () => {
    const t = location.hash.slice(1);
    if (TABS.includes(t) && t !== state.tab) selectTab(t);
});

/* ---------- session drill-down ---------- */

function analyse(id, title) {
    state.scope = { id, title };
    requestContext();
    selectTab("context");
    window.scrollTo({ top: 0 });
}

function clearScope() {
    state.scope = null;
    requestContext();
    window.scrollTo({ top: 0 });
}

/** What the tabs get to work with. Methods are closures, so they are safe to pass around unbound. */
const ui = {
    get prefs() {
        return prefs;
    },
    get scope() {
        return state.scope;
    },
    setPref,
    togglePanel,
    rerender,
    fetchJson: api,
    post,
    refreshContext,
    hold,
    release,
    announce,
    analyse,
    clearScope,
};

/* ---------- controls ---------- */

el.win.addEventListener("change", () => setPref("days", Number(el.win.value)));

el.refresh.addEventListener("click", () => {
    el.refresh.classList.remove("spin");
    void el.refresh.offsetWidth;
    el.refresh.classList.add("spin");
    for (const j of Object.values(jobs)) j.last = 0;
    tick();
});
el.refresh.addEventListener("animationend", () => el.refresh.classList.remove("spin"));

document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    for (const j of Object.values(jobs)) j.last = 0;
    tick();
    updateLive();
});
window.addEventListener("focus", () => {
    jobs.agents.last = 0;
    tick();
});

/* ---------- start ---------- */

async function boot() {
    fill(el.panel.agents, empty("Loading agents…"));
    fill(el.panel.context, empty("Loading usage report…"));
    try {
        prefs = normalizePrefs(await api("prefs", 4000));
    } catch {
        // Defaults are fine; saved choices just are not restored this time.
    }
    el.win.value = String(prefs.days);
    const fromHash = location.hash.slice(1);
    const start = TABS.includes(fromHash) ? fromHash : prefs.tab;
    // The status list is what people come for; give it a head start over the heavier usage report.
    if (start === "agents") jobs.context.last = Date.now() - CONTEXT_MS.background + 1500;
    selectTab(start, { persist: false });
    setInterval(tick, 500);
    setInterval(() => {
        if (document.hidden) return;
        tickTimes(el.panel[state.tab]);
        updateLive();
    }, 1000);
    updateLive();
}

boot();
