import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { EXT_DIR, ARTIFACTS_DIR, isUuid, dbg, shorten } from "./util.mjs";
import { dbStatus } from "./db.mjs";
import * as ev from "./events.mjs";
import { getAgents, sessionDetail } from "./agents.mjs";
import { getContext, digest } from "./context.mjs";
import { createLive, ToggleError, validId } from "./live.mjs";
import { CleanupError } from "./cleanup.mjs";

// One loopback server shared by every open dashboard panel. Everything lives under an
// unguessable path prefix, only the three UI files are served, and nothing but this
// extension's own page may call the API (Host + Origin checks, no CORS headers).
// Routes that change files (clean-up) additionally need an Origin header.

const UI_DIR = join(EXT_DIR, "ui");
const PREFS_FILE = join(ARTIFACTS_DIR, "prefs.json");
const SNAPSHOT_FILE = join(ARTIFACTS_DIR, "inventory.json");
const TOGGLES_FILE = join(ARTIFACTS_DIR, "toggles.json");
// Flat file names only, so a request can never leave ui/.
const UI_FILE_RE = /^[a-z][a-z0-9-]*\.(html|js|css)$/;
const UI_TYPES = {
    html: "text/html; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    css: "text/css; charset=utf-8",
};
const DAYS = [0, 1, 7, 30, 90];
const FILTERS = ["live", "attention", "running", "idle", "recent", "all"];
const TOOL_VIEWS = ["all", "unused", "used", "loaded", "deferred"];
const MAX_BODY = 4096;
// A clean-up request can name up to 200 items.
const MAX_CLEANUP_BODY = 65536;
const REPORT_TTL_MS = 4000;
// HTTP status for each way a switch or a clean-up can fail.
const ERROR_STATUS = { "no-session": 409, locked: 409, unknown: 404, failed: 502, refused: 409, changed: 409, expired: 410, invalid: 400 };
const PLAN_ID_RE = /^[0-9a-f]{32}$/;

const PREF_RULES = {
    tab: (v) => (v === "agents" || v === "context" ? v : undefined),
    days: (v) => (DAYS.includes(v) ? v : undefined),
    filter: (v) => (FILTERS.includes(v) ? v : undefined),
    toolView: (v) => (TOOL_VIEWS.includes(v) ? v : undefined),
    showInternal: (v) => (typeof v === "boolean" ? v : undefined),
    collapsed: (v) =>
        v && typeof v === "object" && !Array.isArray(v)
            ? Object.fromEntries(
                  Object.entries(v)
                      .filter(([k, x]) => /^[a-z0-9-]{1,32}$/.test(k) && typeof x === "boolean")
                      .slice(0, 40),
              )
            : undefined,
};

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const sec = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'self' 'unsafe-inline' data:; object-src 'none'; base-uri 'none'; form-action 'none'",
};

function send(res, status, body, type) {
    res.writeHead(status, { ...sec, "Content-Type": type, "Content-Length": Buffer.byteLength(body) });
    res.end(body);
}

const sendJson = (res, status, value) => send(res, status, JSON.stringify(value), "application/json; charset=utf-8");

async function readBody(req, limit = MAX_BODY) {
    const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") throw new HttpError(415, "JSON body required");
    const chunks = [];
    let size = 0;
    for await (const c of req) {
        size += c.length;
        if (size > limit) throw new HttpError(413, "Body too large");
        chunks.push(c);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
        throw new HttpError(400, "Invalid JSON");
    }
}

async function loadPrefs() {
    try {
        const raw = JSON.parse(await readFile(PREFS_FILE, "utf8"));
        const out = {};
        for (const [k, rule] of Object.entries(PREF_RULES)) {
            const v = rule(raw[k]);
            if (v !== undefined) out[k] = v;
        }
        return out;
    } catch {
        return {};
    }
}

let prefsWrite = Promise.resolve();
function savePrefs(patch) {
    prefsWrite = prefsWrite.then(async () => {
        const next = await loadPrefs();
        for (const [k, rule] of Object.entries(PREF_RULES)) {
            const v = rule(patch[k]);
            if (v !== undefined) next[k] = v;
        }
        await mkdir(ARTIFACTS_DIR, { recursive: true });
        const tmp = `${PREFS_FILE}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
        await rename(tmp, PREFS_FILE);
        return next;
    });
    return prefsWrite.catch((e) => {
        dbg("prefs write failed", e);
        throw new HttpError(500, "Could not save preferences");
    });
}

function parseWindow(raw) {
    const n = raw === null || raw === undefined || raw === "" ? 30 : Number(raw);
    return DAYS.includes(n) ? n : 30;
}

/**
 * `getSession` returns the live SDK session (or null before it is assigned).
 * Options for the standalone dashboard, which has no session: `standalone`, a fixed `port` and a stable `token`.
 * `roots` says where skills, the MCP config and the bin live; it exists so tests can point everything at a temp folder.
 */
export function createDashboard(getSession, { standalone = false, port: wantedPort = 0, token: wantedToken = "", roots } = {}) {
    const live = createLive(getSession, { snapshotFile: SNAPSHOT_FILE, stateFile: TOGGLES_FILE, standalone, roots });
    const instances = new Set();
    const reports = new Map();
    // Bumped whenever cached reports are dropped, so a report that was being built cannot be cached afterwards.
    let reportEpoch = 0;
    const startedAt = Date.now();
    let server = null;
    let starting = null;
    let port = 0;
    const token = wantedToken || randomBytes(16).toString("hex");

    const dropReports = () => {
        reportEpoch++;
        reports.clear();
    };

    const hostId = () => {
        const s = getSession();
        return s && s.sessionId ? s.sessionId : "";
    };

    async function agentsPayload() {
        const [tasks, mcp, src] = await Promise.all([live.tasks(), live.mcp(), live.source()]);
        const a = await getAgents({ hostSessionId: hostId(), tasks: tasks || [] });
        const from = src.sessionId ? a.sessions.find((s) => s.id === src.sessionId) : null;
        return { ...a, mcp: mcp || [], live: { ...src, title: from ? shorten(from.title, 80) : "" } };
    }

    function report(days, session) {
        const key = `${days}|${session}`;
        const hit = reports.get(key);
        if (hit && (hit.pending || Date.now() - hit.at < REPORT_TTL_MS)) return hit.pending || Promise.resolve(hit.value);
        const epoch = reportEpoch;
        const pending = getContext({ days, session }, { live, hostSessionId: hostId() })
            .then((value) => {
                if (epoch === reportEpoch) reports.set(key, { at: Date.now(), value, pending: null });
                return value;
            })
            .catch((e) => {
                const cur = reports.get(key);
                if (cur && cur.pending === pending) reports.delete(key);
                throw e;
            });
        reports.set(key, { at: 0, value: null, pending });
        if (reports.size > 12) reports.delete(reports.keys().next().value);
        return pending;
    }

    const TOGGLERS = {
        skill: (name, on) => live.setSkill(name, on),
        mcp: (name, on) => live.setMcp(name, on),
        instruction: (name, on) => live.setInstruction(name, on),
    };

    /** Switches one skill, MCP server or instruction file for the session that hosts this dashboard. */
    async function toggle(body) {
        const { kind, name, enabled } = body && typeof body === "object" ? body : {};
        if (typeof kind !== "string" || !Object.hasOwn(TOGGLERS, kind)) throw new HttpError(400, "Unknown kind");
        if (!validId(name)) throw new HttpError(400, "Invalid name");
        if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
        try {
            const { effective } = await TOGGLERS[kind](name, enabled);
            return { ok: true, kind, name, enabled, effective };
        } catch (e) {
            if (e instanceof ToggleError) throw new HttpError(ERROR_STATUS[e.code] || 502, e.message);
            throw e;
        } finally {
            dropReports();
        }
    }

    // Wraps the engine's errors so the page gets a status it can act on and a message it can show as is.
    async function cleanup(run) {
        try {
            return await run();
        } catch (e) {
            if (e instanceof CleanupError) throw new HttpError(ERROR_STATUS[e.code] || 502, e.message);
            throw e;
        }
    }

    /** Step one of a clean-up: nothing is changed, the reply says what would happen and holds the plan id to confirm with. */
    async function planCleanup(body) {
        const { action, items } = body && typeof body === "object" ? body : {};
        if (typeof action !== "string") throw new HttpError(400, "Unknown action");
        if (items !== undefined && !Array.isArray(items)) throw new HttpError(400, "items must be a list");
        return cleanup(() => live.planCleanup(action, items));
    }

    /** Step two: carries out exactly what the plan showed. Asking again with the same plan returns the first result. */
    async function applyCleanup(body) {
        const { planId } = body && typeof body === "object" ? body : {};
        if (typeof planId !== "string" || !PLAN_ID_RE.test(planId)) throw new HttpError(400, "Invalid plan");
        try {
            return await cleanup(() => live.applyCleanup(planId));
        } finally {
            dropReports();
        }
    }

    async function api(req, res, route, url) {
        const method = req.method;
        if (route === "agents" && method === "GET") return sendJson(res, 200, await agentsPayload());
        if (route === "context" && method === "GET") {
            const session = url.searchParams.get("session") || "";
            if (session && !isUuid(session)) throw new HttpError(400, "Invalid session id");
            return sendJson(res, 200, await report(parseWindow(url.searchParams.get("days")), session));
        }
        if (route.startsWith("session/") && method === "GET") {
            const id = route.slice(8);
            if (!isUuid(id)) throw new HttpError(400, "Invalid session id");
            const detail = await sessionDetail(id);
            if (!detail) throw new HttpError(404, "Unknown session");
            return sendJson(res, 200, detail);
        }
        if (route === "prefs") {
            if (method === "GET") return sendJson(res, 200, await loadPrefs());
            if (method === "POST") return sendJson(res, 200, await savePrefs(await readBody(req)));
        }
        if (route === "toggle" && method === "POST") return sendJson(res, 200, await toggle(await readBody(req)));
        if (route === "cleanup/bin" && method === "GET") return sendJson(res, 200, await cleanup(() => live.bin()));
        if (route === "cleanup/plan" && method === "POST") return sendJson(res, 200, await planCleanup(await readBody(req, MAX_CLEANUP_BODY)));
        if (route === "cleanup/apply" && method === "POST") return sendJson(res, 200, await applyCleanup(await readBody(req, MAX_CLEANUP_BODY)));
        if (route === "health" && method === "GET") {
            return sendJson(res, 200, {
                ok: true,
                mode: standalone ? "standalone" : "app",
                pid: process.pid,
                node: process.version,
                uptimeSec: Math.round((Date.now() - startedAt) / 1000),
                panels: instances.size,
                hostSessionId: hostId(),
                live: await live.source(),
                db: dbStatus(),
                rpcErrors: live.errors(),
                index: ev.indexProgress(),
            });
        }
        throw new HttpError(route.startsWith("session/") || /^cleanup\/(bin|plan|apply)$/.test(route) || route === "prefs" || route === "toggle" ? 405 : 404, "Not found");
    }

    function trustedHost(req) {
        const host = String(req.headers.host || "");
        return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
    }

    // The app embeds the page cross-site, so only API calls must prove they come from the page itself.
    // Calls that change files (`strict`) must also carry the page's Origin, which browsers always send on a POST.
    function trustedApiCall(req, strict = false) {
        const origin = req.headers.origin;
        if (origin ? origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}` : strict) return false;
        const site = req.headers["sec-fetch-site"];
        return strict ? site === "same-origin" : !site || site === "same-origin" || site === "none";
    }

    // Fetch metadata is the only evidence the extension log gets of how the app embeds the page.
    const fetchMeta = (req) =>
        `dest=${req.headers["sec-fetch-dest"] || "-"} site=${req.headers["sec-fetch-site"] || "-"} mode=${req.headers["sec-fetch-mode"] || "-"} origin=${req.headers.origin || "-"}`;
    let apiSeen = false;

    async function handle(req, res) {
        try {
            if (!trustedHost(req)) throw new HttpError(403, "Forbidden");
            if (req.method !== "GET" && req.method !== "POST") throw new HttpError(405, "Method not allowed");
            const url = new URL(req.url || "/", "http://127.0.0.1");
            const prefix = `/${token}/`;
            if (url.pathname === `/${token}`) {
                res.writeHead(308, { ...sec, Location: prefix });
                return res.end();
            }
            if (!url.pathname.startsWith(prefix)) throw new HttpError(404, "Not found");
            const rel = url.pathname.slice(prefix.length);
            if (rel.startsWith("api/")) {
                if (!trustedApiCall(req, req.method === "POST" && rel.startsWith("api/cleanup/"))) {
                    dbg("api call rejected", fetchMeta(req));
                    throw new HttpError(403, "Forbidden");
                }
                if (!apiSeen) {
                    apiSeen = true;
                    dbg("first api call after page load", fetchMeta(req));
                }
                return await api(req, res, rel.slice(4), url);
            }
            const name = rel === "" ? "index.html" : rel;
            if (req.method !== "GET" || !UI_FILE_RE.test(name)) throw new HttpError(404, "Not found");
            if (name === "index.html") {
                apiSeen = false;
                dbg("page load", fetchMeta(req));
            }
            let body;
            try {
                body = await readFile(join(UI_DIR, name));
            } catch (e) {
                throw e && e.code === "ENOENT" ? new HttpError(404, "Not found") : e;
            }
            return send(res, 200, body, UI_TYPES[name.slice(name.lastIndexOf(".") + 1)]);
        } catch (e) {
            const status = e instanceof HttpError ? e.status : 500;
            if (status === 500) dbg("request failed", req.url && req.url.replace(token, "<token>"), e);
            if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "Internal error" : e.message });
            else res.destroy();
        }
    }

    async function ensureServer() {
        if (server) return;
        if (!starting) {
            starting = new Promise((resolve, reject) => {
                const s = createServer((req, res) => void handle(req, res));
                s.on("error", reject);
                s.listen(wantedPort, "127.0.0.1", () => {
                    server = s;
                    port = s.address().port;
                    s.removeListener("error", reject);
                    s.on("error", (e) => dbg("server error", e));
                    resolve();
                });
            }).finally(() => {
                starting = null;
            });
        }
        await starting;
    }

    async function closeServer() {
        const s = server;
        server = null;
        port = 0;
        dropReports();
        if (!s) return;
        s.closeAllConnections();
        await new Promise((resolve) => s.close(() => resolve()));
    }

    return {
        /** Registers a panel and returns the URL it should load. */
        async attach(instanceId) {
            await ensureServer();
            instances.add(instanceId);
            return `http://127.0.0.1:${port}/${token}/`;
        },
        async detach(instanceId) {
            instances.delete(instanceId);
            if (instances.size === 0) await closeServer();
        },
        async shutdown() {
            instances.clear();
            await closeServer();
        },
        refresh() {
            live.invalidate();
            dropReports();
        },
        /** Puts back the instruction switches remembered for this session, if the app has lost them. */
        restore: () => live.restore(),

        /** Compact, prompt-free status for the agent-facing `get_status` action. */
        async status({ limit = 15, includeIdle = true } = {}) {
            const a = await agentsPayload();
            const rank = { waiting: 0, error: 1, running: 2, stale: 3, idle: 4 };
            // Same default view as the dashboard: housekeeping sessions are not agents the user runs.
            const shown = a.sessions.filter((s) => s.kind !== "internal");
            const count = (f) => shown.filter(f).length;
            const rows = shown
                .filter((s) => s.loaded || s.state === "running" || s.state === "waiting" || s.attention)
                .filter((s) => includeIdle || s.state !== "idle")
                .sort((x, y) => (rank[x.state] ?? 9) - (rank[y.state] ?? 9) || y.lastActivity - x.lastActivity)
                .slice(0, limit)
                .map((s) => ({
                    id: s.id,
                    title: shorten(s.title, 80),
                    state: s.state,
                    detail: s.detail,
                    client: s.client,
                    kind: s.kind,
                    model: s.model || undefined,
                    contextPct: s.ctx ? Math.round(s.ctx.pct) : undefined,
                    currentTool: s.current ? s.current.name : undefined,
                    busySince: s.busySince ? new Date(s.busySince).toISOString() : undefined,
                    pending: s.pending.tools || s.pending.perms || s.pending.subagents ? s.pending : undefined,
                    project: s.project || undefined,
                    isThisSession: s.isHost || undefined,
                }));
            return {
                at: new Date(a.at).toISOString(),
                counts: {
                    running: count((s) => s.state === "running"),
                    waiting: count((s) => s.state === "waiting"),
                    attention: count((s) => s.attention),
                    live: count((s) => s.loaded),
                    runtimes: a.counts.runtimes,
                    recent24h: count((s) => a.at - s.lastActivity < 86400_000),
                    total: shown.length,
                    internalHidden: a.sessions.length - shown.length,
                },
                runtimes: a.runtimes.map((r) => ({ pid: r.pid, kind: r.kind, sessions: r.sessions, running: r.running, rssMb: r.rssMb })),
                sessions: rows,
                mcpProblems: a.mcp.filter((m) => m.enabled && (m.status === "failed" || m.status === "needs-auth")).map((m) => ({ name: m.name, status: m.status, error: m.error || undefined })),
                inventory: a.live.mode === "snapshot" ? { source: "snapshot", at: new Date(a.live.at).toISOString() } : { source: a.live.mode },
                automations: a.automations.length,
            };
        },
        async contextDigest({ days = 30, session = "" } = {}) {
            return digest(await report(parseWindow(days), isUuid(session) ? session : ""));
        },
    };
}
