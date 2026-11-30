import { readFile, stat } from "node:fs/promises";
import { join, basename } from "node:path";
import { SESSION_STATE, parseMs, shorten, mapLimit, dbg } from "./util.mjs";
import { all, openDb } from "./db.mjs";
import { scanLocks, psInfo, runtimeKind, looksLikeCopilot } from "./procs.mjs";
import * as ev from "./events.mjs";

const PERM_GRACE_MS = 2000;
const BUSY_TURN_MS = 30 * 60_000;
const BUSY_SIG_MS = 10 * 60_000;
const BUSY_PENDING_MS = 6 * 3600_000;
const ERROR_FRESH_MS = 15 * 60_000;
const QUIET_MS = 10 * 60_000;
const RECENT_ORPHAN_MS = 7 * 86400_000;
const BUSY_SINCE_MAX_MS = 12 * 3600_000;
const CACHE_MS = 1200;

const wsCache = new Map();

async function readWorkspace(id) {
    const p = join(SESSION_STATE, id, "workspace.yaml");
    try {
        const s = await stat(p);
        const c = wsCache.get(id);
        if (c && c.mtimeMs === s.mtimeMs) return c.data;
        const data = {};
        for (const line of (await readFile(p, "utf8")).split("\n")) {
            const m = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
            if (!m) continue;
            let v = m[2].trim();
            if (v.length > 1 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) v = v.slice(1, -1);
            data[m[1]] = v;
        }
        wsCache.set(id, { mtimeMs: s.mtimeMs, data });
        return data;
    } catch {
        return null;
    }
}

function clientOf(name) {
    if (!name || name === "github/autopilot") return "app";
    if (/plugin-management/i.test(name)) return "internal";
    if (/intellij|jetbrains/i.test(name)) return "intellij";
    if (/vscode|vs-code/i.test(name)) return "vscode";
    return "other";
}

function inferBusy(lv, now) {
    if (lv.pendingTools.length && now - lv.sigTs < BUSY_PENDING_MS) return true;
    if (lv.pendingSubs.length && now - lv.sigTs < BUSY_PENDING_MS) return true;
    if (lv.turnOpen && now - lv.turnTs < BUSY_TURN_MS) return true;
    if ((lv.sigType === "user.message" || lv.sigType === "tool.execution_complete") && now - lv.sigTs < BUSY_SIG_MS) return true;
    return false;
}

function derive({ row, loaded, lv, now }) {
    if (row && row.archived_at) return { state: "archived", detail: "Archived" };

    if (loaded && lv) {
        const perm = lv.pendingPerms.filter((p) => now - p.ts >= PERM_GRACE_MS).sort((a, b) => a.ts - b.ts)[0];
        if (perm) return { state: "waiting", detail: `Waiting for approval (${perm.kind})`, since: perm.ts };
        const ask = lv.pendingTools.find((t) => t.name === "ask_user" || t.name === "exit_plan_mode");
        if (ask) {
            return { state: "waiting", detail: ask.name === "ask_user" ? "Waiting for your answer" : "Waiting for plan approval", since: ask.ts };
        }
    }

    const remote = !!row && row.execution_location && row.execution_location !== "local";
    const running = row ? !!row.is_running && (loaded || remote) : loaded && !!lv && inferBusy(lv, now);
    if (running) return { state: "running", detail: "Running" };

    if (row && row.is_running && !loaded) {
        return { state: "stale", detail: "Marked as running, but no live runtime holds this session" };
    }
    if (row && row.was_interrupted && loaded) {
        return { state: "error", detail: row.interruption_reason ? `Interrupted: ${row.interruption_reason}` : "Interrupted" };
    }
    if (loaded && lv && lv.errors.length) {
        const e = lv.errors[lv.errors.length - 1];
        if (now - e.ts < ERROR_FRESH_MS && e.ts >= lv.sigTs) {
            return { state: "error", detail: shorten(`${e.type ? e.type + ": " : ""}${e.message}`, 140), since: e.ts };
        }
    }
    if (loaded) return { state: "idle", detail: "Idle" };
    return { state: "closed", detail: "Not loaded" };
}

const rank = { waiting: 0, error: 0, stale: 0, running: 1, idle: 2, closed: 3, archived: 4 };

function dbRows() {
    const sessions = all("sessions", "SELECT * FROM sessions");
    const ws = new Map(
        all(
            "workspaces",
            `SELECT w.session_id, w.name, w.branch, w.workspace_type, w.creator_session_id,
                    w.created_pr_number, w.created_pr_state, w.created_pr_html_url,
                    w.source_pr_number, w.source_pr_state, w.source_pr_html_url,
                    w.last_diff_files_changed, w.last_diff_insertions, w.last_diff_deletions,
                    p.name AS project_name
             FROM workspaces w LEFT JOIN projects p ON p.id = w.project_id
             WHERE w.session_id IS NOT NULL`,
        ).map((r) => [r.session_id, r]),
    );
    const coordinators = new Set(all("coordinators", "SELECT session_id FROM persistent_projects").map((r) => r.session_id));
    const parents = new Map(
        all("chat_parents", "SELECT session_id, parent_session_id, coordinating_creator_session_id FROM chat_parent_links").map((r) => [
            r.session_id,
            r.coordinating_creator_session_id || r.parent_session_id || null,
        ]),
    );
    const since = new Date(Date.now() - 30 * 86400_000).toISOString();
    const origins = new Map(
        all(
            "workflow_runs",
            `SELECT r.session_id, r.status, r.trigger, w.name
             FROM workflow_runs r JOIN workflows w ON w.id = r.task_id
             WHERE r.session_id IS NOT NULL AND r.started_at >= ?`,
            [since],
        ).map((r) => [r.session_id, { name: r.name || "Workflow", status: r.status || "", trigger: r.trigger || "" }]),
    );
    const scheduled = new Set(all("session_automations", "SELECT session_id FROM session_automations WHERE paused_at IS NULL").map((r) => r.session_id));
    return { sessions, ws, coordinators, parents, origins, scheduled };
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const two = (n) => String(Number.isFinite(n) ? n : 0).padStart(2, "0");

function describeSchedule(r) {
    if (r.cron_expression) return `cron ${r.cron_expression}`;
    switch (r.interval) {
        case "once":
            return "once";
        case "minutes":
            return r.every_minutes ? `every ${r.every_minutes} min` : "every few minutes";
        case "hourly":
            return `hourly at :${two(r.schedule_minute)}`;
        case "daily":
            return `daily ${two(r.schedule_hour)}:${two(r.schedule_minute)}`;
        case "weekly":
            return `${DAYS[r.schedule_day] || "weekly"} ${two(r.schedule_hour)}:${two(r.schedule_minute)}`;
        case "manual":
            return "manual";
        default:
            return r.interval || "";
    }
}

// Prompts are never shown: automations are identified by name only.
function automations() {
    const out = [];
    for (const r of all("session_automations", "SELECT * FROM session_automations")) {
        out.push({
            kind: "session",
            name: r.name || "Session automation",
            schedule: describeSchedule(r),
            lastRun: parseMs(r.last_run_at),
            nextRun: parseMs(r.next_run_at),
            paused: !!r.paused_at,
            sessionId: r.session_id || "",
            lastStatus: "",
            lastError: "",
        });
    }
    for (const r of all(
        "workflows",
        `SELECT w.*,
                (SELECT status FROM workflow_runs x WHERE x.task_id = w.id ORDER BY x.started_at DESC LIMIT 1) AS last_status,
                (SELECT error_message FROM workflow_runs x WHERE x.task_id = w.id ORDER BY x.started_at DESC LIMIT 1) AS last_error
         FROM workflows w`,
    )) {
        out.push({
            kind: "workflow",
            name: r.name || "Workflow",
            schedule: describeSchedule(r),
            lastRun: parseMs(r.last_run_at),
            nextRun: parseMs(r.next_run_at),
            paused: !r.enabled,
            sessionId: "",
            lastStatus: r.last_status || "",
            lastError: shorten(r.last_error || "", 160),
        });
    }
    for (const r of all("agent_merge", "SELECT session_id, name, agent_merge_interval_secs, agent_merge_last_run_at FROM workspaces WHERE agent_merge_enabled = 1")) {
        out.push({
            kind: "agent-merge",
            name: r.name || "Agent merge",
            schedule: r.agent_merge_interval_secs ? `every ${Math.max(1, Math.round(r.agent_merge_interval_secs / 60))} min` : "",
            lastRun: parseMs(r.agent_merge_last_run_at),
            nextRun: 0,
            paused: false,
            sessionId: r.session_id || "",
            lastStatus: "",
            lastError: "",
        });
    }
    return out;
}

async function liveRuntimes() {
    const raw = await scanLocks();
    const pids = [...new Set([...raw.values()].flat())];
    const ps = await psInfo(pids);
    const trust = ps.size > 0;
    const locks = new Map();
    for (const [id, list] of raw) {
        const ok = list.filter((pid) => {
            if (!trust) return true;
            const p = ps.get(pid);
            return !!p && looksLikeCopilot(p.command);
        });
        if (ok.length) locks.set(id, ok);
    }
    return { locks, ps };
}

let cached = { at: 0, value: null };
let inflight = null;

function base() {
    const now = Date.now();
    if (cached.value && now - cached.at < CACHE_MS) return Promise.resolve(cached.value);
    if (inflight) return inflight;
    inflight = build()
        .then((v) => {
            cached = { at: Date.now(), value: v };
            return v;
        })
        .finally(() => {
            inflight = null;
        });
    return inflight;
}

/**
 * Everything the Agents tab shows. `extra` carries what only the host session can provide
 * (its id and background tasks); it is applied per call so the shared cache never depends on the caller.
 */
export async function getAgents(extra = {}) {
    await openDb();
    const v = await base();
    const host = extra.hostSessionId || "";
    if (!host) return v;
    return {
        ...v,
        hostSessionId: host,
        sessions: v.sessions.map((r) => (r.id === host ? { ...r, isHost: true, ...(Array.isArray(extra.tasks) ? { tasks: extra.tasks } : {}) } : r)),
    };
}

export function invalidateAgents() {
    cached = { at: 0, value: null };
}

/** Titles for arbitrary session ids, including old ones outside the live list (DB title, else workspace.yaml). */
export async function resolveTitles(ids) {
    await openDb();
    const dbTitle = new Map(all("titles", "SELECT id, title FROM sessions").map((r) => [r.id, r.title]));
    const out = new Map();
    await mapLimit([...ids].slice(0, 300), 8, async (id) => {
        let t = dbTitle.get(id) || "";
        if (!t) {
            const y = await readWorkspace(id);
            t = (y && (y.name || (y.cwd && basename(y.cwd)))) || "";
        }
        if (t) out.set(id, shorten(t, 120));
    });
    return out;
}

async function build() {
    const now = Date.now();
    const { sessions: dbSessions, ws, coordinators, parents, origins, scheduled } = dbRows();
    const { locks, ps } = await liveRuntimes();
    // Same window as the orphan (non-DB) session list below, so the list doesn't depend on which tab was opened first.
    await ev.refreshHot(new Set(locks.keys()), RECENT_ORPHAN_MS);

    const byId = new Map(dbSessions.map((r) => [r.id, r]));
    const ids = new Set(byId.keys());
    for (const st of ev.allStates()) {
        if (ids.has(st.id)) continue;
        if (locks.has(st.id) || now - st.mtimeMs < RECENT_ORPHAN_MS) ids.add(st.id);
    }
    for (const id of locks.keys()) ids.add(id);

    const children = new Map();
    const buildRow = async (id) => {
        const row = byId.get(id) || null;
        const w = ws.get(id) || null;
        const yaml = row ? null : await readWorkspace(id);
        const st = ev.getState(id);
        const lv = st ? ev.liveView(st) : null;
        const pids = locks.get(id) || [];
        const loaded = pids.length > 0;
        const d = derive({ row, loaded, lv, now });

        const client = row ? "app" : clientOf(yaml && yaml.client_name);
        let kind = "chat";
        if (row) kind = coordinators.has(id) ? "coordinator" : row.session_type === "project" ? "project" : row.session_type === "agent" ? "agent" : "chat";
        else kind = client === "internal" ? "internal" : "ide";

        const parent = (w && w.creator_session_id) || parents.get(id) || null;
        if (parent) children.set(parent, (children.get(parent) || 0) + 1);

        const lastActivity = Math.round(Math.max(lv ? lv.lastTs : 0, st ? st.mtimeMs : 0, row ? parseMs(row.updated_at) : 0, yaml ? parseMs(yaml.updated_at) : 0));
        const totals = st && !row ? ev.sessionTotals(st) : null;

        let ctx = null;
        const cur = row ? row.context_current_tokens : lv && lv.lastCtx.tokens;
        const lim = row ? row.context_input_token_limit : lv && lv.lastCtx.limit;
        if (cur > 0 && lim > 0) {
            ctx = {
                tokens: cur,
                limit: lim,
                pct: Math.round((cur / lim) * 1000) / 10,
                system: row ? row.context_system_tokens || 0 : 0,
                tools: row ? row.context_tool_definitions_tokens || 0 : 0,
                conv: row ? row.context_conversation_tokens || 0 : 0,
            };
        }

        const running = d.state === "running";
        let current = null;
        if (running && lv) {
            const p = lv.pendingTools.slice().sort((a, b) => b.ts - a.ts)[0];
            if (p) current = { name: p.name, since: p.ts };
            else if (lv.turnOpen) current = { name: "thinking", since: lv.turnTs };
        }
        const quiet = running && lv && !lv.pendingTools.length && !lv.pendingSubs.length ? now - lv.lastTs : 0;

        const title = (row && row.title) || (w && w.name) || (yaml && yaml.name) || (yaml && yaml.cwd && basename(yaml.cwd)) || "Untitled";
        const pr = w && (w.created_pr_number ? { n: w.created_pr_number, state: w.created_pr_state, url: w.created_pr_html_url } : w.source_pr_number ? { n: w.source_pr_number, state: w.source_pr_state, url: w.source_pr_html_url } : null);

        return {
            id,
            short: id.slice(0, 8),
            title: shorten(title, 120),
            kind,
            client,
            project: (w && w.project_name) || "",
            branch: (w && w.branch) || (yaml && yaml.branch) || (st && st.start && st.start.branch) || "",
            workspaceType: (w && w.workspace_type) || "",
            cwd: yaml ? yaml.cwd || "" : "",
            pr: pr || null,
            diff: w && w.last_diff_files_changed != null ? { files: w.last_diff_files_changed, add: w.last_diff_insertions || 0, del: w.last_diff_deletions || 0 } : null,
            model: (row && row.model) || (lv && lv.model) || "",
            effort: (row && row.reasoning_effort) || (lv && lv.effort) || "",
            agent: (row && row.agent) || "",
            state: d.state,
            detail: d.detail,
            stateSince: d.since || 0,
            attention: d.state === "waiting" || d.state === "error" || d.state === "stale",
            loaded,
            pid: pids[0] || 0,
            createdAt: parseMs(row ? row.created_at : yaml && yaml.created_at),
            lastActivity,
            busySince: running && lv && lv.lastUserTs && now - lv.lastUserTs < BUSY_SINCE_MAX_MS ? lv.lastUserTs : 0,
            current,
            quietMs: quiet,
            quiet: quiet > QUIET_MS,
            ctx,
            tokens: row
                ? { input: row.total_input_tokens || 0, output: row.total_output_tokens || 0, cached: row.total_cached_tokens || 0, reasoning: row.total_reasoning_tokens || 0 }
                : totals
                  ? { input: totals.input, output: totals.output, cached: totals.cacheRead, reasoning: totals.reasoning }
                  : null,
            aiu: row ? (row.total_nano_aiu || 0) / 1e9 : totals ? totals.nano / 1e9 : 0,
            pending: lv
                ? { tools: lv.pendingTools.length, perms: lv.pendingPerms.length, subagents: lv.pendingSubs.length }
                : { tools: 0, perms: 0, subagents: 0 },
            subagents: lv ? lv.pendingSubs.map((s) => ({ name: s.display || s.name, since: s.ts, model: s.model })) : [],
            parent,
            children: 0,
            fromDb: !!row,
            isHost: false,
            origin: origins.get(id) || null,
            scheduled: scheduled.has(id),
        };
    };
    const rows = (
        await mapLimit([...ids], 8, async (id) => {
            try {
                return await buildRow(id);
            } catch (e) {
                dbg("row", id.slice(0, 8), e);
                return null;
            }
        })
    ).filter(Boolean);

    for (const r of rows) r.children = children.get(r.id) || 0;
    rows.sort((a, b) => rank[a.state] - rank[b.state] || b.lastActivity - a.lastActivity);

    const runtimes = [];
    const perPid = new Map();
    for (const r of rows) if (r.pid) perPid.set(r.pid, (perPid.get(r.pid) || []).concat(r));
    for (const [pid, list] of perPid) {
        const p = ps.get(pid);
        runtimes.push({
            pid,
            kind: p ? runtimeKind(p.command) : "unknown",
            host: pid === process.ppid,
            uptimeSec: p ? p.uptimeSec : 0,
            rssMb: p ? Math.round(p.rssKb / 1024) : 0,
            cpu: p ? p.cpu : 0,
            sessions: list.length,
            running: list.filter((r) => r.state === "running").length,
            clients: [...new Set(list.map((r) => r.client))],
        });
    }
    runtimes.sort((a, b) => b.sessions - a.sessions);

    const count = (f) => rows.filter(f).length;
    return {
        at: now,
        counts: {
            running: count((r) => r.state === "running"),
            waiting: count((r) => r.state === "waiting"),
            attention: count((r) => r.attention),
            live: count((r) => r.loaded),
            runtimes: runtimes.length,
            recent24h: count((r) => now - r.lastActivity < 86400_000),
            total: rows.length,
        },
        sessions: rows,
        runtimes,
        automations: automations(),
        hostSessionId: "",
    };
}

export async function sessionDetail(id) {
    const agents = await getAgents();
    const base = agents.sessions.find((s) => s.id === id);
    if (!base) return null;
    const st = ev.getState(id);
    if (st) await ev.refreshFile(id);
    const agg = ev.aggregate({ sessionId: id });
    const lv = st ? ev.liveView(st) : null;
    return {
        ...base,
        recent: lv ? lv.recent : [],
        pendingTools: lv ? lv.pendingTools : [],
        pendingPerms: lv ? lv.pendingPerms : [],
        errors: lv ? lv.errors : [],
        compactions: st ? st.compactions.slice(-5) : [],
        tools: agg.tools.sort((a, b) => b.calls - a.calls).slice(0, 12),
        skills: agg.skills,
        subagentRuns: agg.agents,
        usage: agg.total,
        perms: agg.perms,
        userMsgs: agg.userMsgs,
    };
}
