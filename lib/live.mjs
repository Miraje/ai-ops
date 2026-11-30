import { readFile, writeFile, rename, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { dbg, parseMs, shorten } from "./util.mjs";

// Data that only the session hosting this extension can provide (session.rpc.*).
// Every call is time-boxed, cached and failure-tolerant: a missing answer degrades
// one panel, never the whole dashboard. Tool/skill descriptions and task prompts
// are reduced to sizes and names right here and never leave this module.
//
// The inventory (tools, MCP servers, skills, agents) is also saved to a snapshot file whenever it
// is read from a live session. The standalone dashboard, which has no session, reads that file.

const RPC_TIMEOUT_MS = 4000;
const RETRY_MS = 3000;
const TTL = { tools: 20_000, mcp: 10_000, skills: 60_000, agents: 60_000, tasks: 2_000 };
const SKILL_MARKUP_CHARS = 60;
const CHARS_PER_TOKEN = 3.5;
const SNAPSHOT_KEYS = ["tools", "mcp", "skills", "agents"];
const SNAPSHOT_VERSION = 1;
const SNAPSHOT_MAX_ITEMS = 5000;
const SNAPSHOT_FLUSH_MS = 500;
const SNAPSHOT_REFRESH_MS = 30_000;
const SNAPSHOT_RECHECK_MS = 3000;

function timed(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const asMs = (v) => (typeof v === "number" && Number.isFinite(v) ? v : parseMs(v));
const names = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : v && typeof v === "object" ? Object.keys(v) : []);

function compactTools(meta) {
    const out = [];
    for (const t of (meta && meta.tools) || []) {
        if (!t || typeof t.name !== "string") continue;
        const alt = [];
        if (t.namespacedName) alt.push(t.namespacedName);
        if (t.mcpServerName && t.mcpToolName) alt.push(`${t.mcpServerName}-${t.mcpToolName}`);
        out.push({
            name: t.name,
            alt,
            srv: t.mcpServerName || "",
            deferred: !!t.deferLoading,
            bytes: JSON.stringify({ name: t.name, description: t.description, input_schema: t.input_schema }).length,
        });
    }
    return out;
}

async function fetchMcp(s) {
    const [conf, live] = await Promise.all([s.rpc.mcp.listConfigured().catch(() => null), s.rpc.mcp.list().catch(() => null)]);
    const servers = new Map();
    for (const sv of (conf && conf.servers) || []) {
        servers.set(sv.name, {
            name: sv.name,
            enabled: sv.enabled !== false,
            source: sv.source || "",
            status: (sv.live && sv.live.status) || "",
            toolsLoaded: sv.live && Number.isFinite(sv.live.toolsLoaded) ? sv.live.toolsLoaded : null,
            error: shorten((sv.live && sv.live.error) || "", 220),
        });
    }
    const host = (live && live.host) || {};
    const failed = host.failedServers && typeof host.failedServers === "object" ? host.failedServers : {};
    for (const name of Object.keys(failed)) {
        const e = servers.get(name) || { name, enabled: true, source: "", status: "", toolsLoaded: null, error: "" };
        e.status = "failed";
        e.error = e.error || shorten((failed[name] && failed[name].message) || "", 220);
        servers.set(name, e);
    }
    for (const name of names(host.needsAuthServers)) {
        const e = servers.get(name) || { name, enabled: true, source: "", status: "", toolsLoaded: null, error: "" };
        e.status = "needs-auth";
        servers.set(name, e);
    }
    if (!conf && !live) throw new Error("mcp RPC unavailable");
    return [...servers.values()];
}

function compactSkills(res) {
    return ((res && res.skills) || []).map((k) => ({
        name: String(k.name || ""),
        source: String(k.source || ""),
        enabled: k.enabled !== false,
        userInvocable: !!k.userInvocable,
        tokens: Math.ceil((String(k.name || "").length + String(k.description || "").length + SKILL_MARKUP_CHARS) / CHARS_PER_TOKEN),
    }));
}

function compactAgents(res) {
    return ((res && res.agents) || []).map((a) => ({
        name: String(a.name || ""),
        source: String(a.source || ""),
        toolsN: Array.isArray(a.tools) ? a.tools.length : null,
        model: String(a.model || ""),
    }));
}

function compactTasks(res) {
    return ((res && res.tasks) || []).map((t) =>
        t.type === "shell"
            ? { kind: "shell", id: String(t.id || ""), name: "shell", desc: shorten(t.description || "", 100), status: String(t.status || ""), startedAt: asMs(t.startedAt), completedAt: asMs(t.completedAt), pid: t.pid || 0, model: "" }
            : {
                  kind: "agent",
                  id: String(t.id || ""),
                  name: String(t.displayName || t.agentType || "agent"),
                  desc: shorten(t.description || "", 100),
                  status: String(t.status || ""),
                  startedAt: asMs(t.startedAt),
                  completedAt: asMs(t.completedAt),
                  pid: 0,
                  model: String(t.resolvedModel || t.model || ""),
              },
    );
}

function parseSnapshot(raw) {
    if (!raw || raw.v !== SNAPSHOT_VERSION || typeof raw.sessionId !== "string" || !raw.parts || typeof raw.parts !== "object") return null;
    const parts = {};
    for (const key of SNAPSHOT_KEYS) {
        const p = raw.parts[key];
        if (!p || !Array.isArray(p.value) || !Number.isFinite(p.at)) continue;
        parts[key] = { at: p.at, value: p.value.slice(0, SNAPSHOT_MAX_ITEMS).filter((x) => x && typeof x.name === "string") };
    }
    return Object.keys(parts).length ? { sessionId: raw.sessionId, parts } : null;
}

/** Saves what a live session reports; one snapshot always comes from a single session. */
function createSnapshotWriter(file) {
    let mine = null;
    let timer = null;
    let lastWrite = 0;
    let chain = Promise.resolve();

    async function write(own) {
        let parts = {};
        try {
            // Keep the other parts of the same session that this process has not fetched yet.
            const old = parseSnapshot(JSON.parse(await readFile(file, "utf8")));
            if (old && old.sessionId === own.sessionId) parts = old.parts;
        } catch {
            /* no usable snapshot yet */
        }
        for (const [key, p] of Object.entries(own.parts)) parts[key] = { at: p.at, value: p.value };
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify({ v: SNAPSHOT_VERSION, sessionId: own.sessionId, parts }), { mode: 0o600 });
        await rename(tmp, file);
        lastWrite = Date.now();
    }

    function flush() {
        timer = null;
        const own = mine;
        if (!own) return;
        chain = chain.then(() => write(own)).catch((e) => dbg("snapshot write failed", e));
    }

    return function remember(sessionId, key, value) {
        if (!sessionId || !SNAPSHOT_KEYS.includes(key) || !Array.isArray(value)) return;
        // An empty tool list means the session was not ready, not that it has no tools.
        if (key === "tools" && !value.length) return;
        if (!mine || mine.sessionId !== sessionId) mine = { sessionId, parts: {} };
        const json = JSON.stringify(value);
        const prev = mine.parts[key];
        mine.parts[key] = { at: Date.now(), json, value };
        const changed = !prev || prev.json !== json;
        if (timer || (!changed && Date.now() - lastWrite < SNAPSHOT_REFRESH_MS)) return;
        timer = setTimeout(flush, SNAPSHOT_FLUSH_MS);
        if (timer.unref) timer.unref();
    };
}

/** Reads the snapshot file, re-reading only when it changed on disk. */
function createSnapshotReader(file) {
    let cache = null;
    return {
        async read() {
            const now = Date.now();
            if (cache && now - cache.checked < SNAPSHOT_RECHECK_MS) return cache.data;
            let mtime = 0;
            try {
                mtime = (await stat(file)).mtimeMs;
            } catch {
                cache = { checked: now, mtime: 0, data: null };
                return null;
            }
            if (cache && cache.mtime === mtime) {
                cache.checked = now;
                return cache.data;
            }
            let data = null;
            try {
                data = parseSnapshot(JSON.parse(await readFile(file, "utf8")));
            } catch (e) {
                dbg("snapshot unreadable", e);
            }
            cache = { checked: now, mtime, data };
            return data;
        },
        forget() {
            cache = null;
        },
    };
}

/**
 * `getSession` returns the live SDK session, or null while it isn't available yet.
 * With `standalone`, there is never a session: the inventory comes from the snapshot file instead.
 */
export function createLive(getSession, { snapshotFile = "", standalone = false } = {}) {
    const entries = new Map();
    const inflight = new Map();
    const remember = snapshotFile && !standalone ? createSnapshotWriter(snapshotFile) : null;
    const reader = snapshotFile && standalone ? createSnapshotReader(snapshotFile) : null;

    const fromSnapshot = async (key) => {
        const snap = reader ? await reader.read() : null;
        return snap && snap.parts[key] ? snap.parts[key].value : null;
    };

    function get(key, ttl, fn) {
        if (standalone) return SNAPSHOT_KEYS.includes(key) ? fromSnapshot(key) : Promise.resolve(null);
        const e = entries.get(key);
        const now = Date.now();
        if (e && now - e.at < (e.ok ? ttl : RETRY_MS)) return Promise.resolve(e.value);
        if (inflight.has(key)) return inflight.get(key);
        const s = getSession();
        if (!s || !s.rpc) return Promise.resolve(e ? e.value : null);
        const p = timed(Promise.resolve().then(() => fn(s)), RPC_TIMEOUT_MS, key)
            .then((value) => {
                entries.set(key, { at: Date.now(), ok: true, value, error: "" });
                if (remember) remember(s.sessionId, key, value);
                return value;
            })
            .catch((err) => {
                const msg = shorten(String((err && err.message) || err), 200);
                dbg("rpc", key, msg);
                entries.set(key, { at: Date.now(), ok: false, value: e ? e.value : null, error: msg });
                return e ? e.value : null;
            })
            .finally(() => inflight.delete(key));
        inflight.set(key, p);
        return p;
    }

    return {
        tools: () => get("tools", TTL.tools, async (s) => compactTools(await s.rpc.tools.getCurrentMetadata())),
        mcp: () => get("mcp", TTL.mcp, fetchMcp),
        skills: () => get("skills", TTL.skills, async (s) => compactSkills(await s.rpc.skills.list())),
        agents: () => get("agents", TTL.agents, async (s) => compactAgents(await s.rpc.agent.list({ includeBuiltInAgents: true }))),
        tasks: () => get("tasks", TTL.tasks, async (s) => compactTasks(await s.rpc.tasks.list())),
        /** Errors of the most recent attempt per RPC, for the diagnostics panel. */
        errors: () => Object.fromEntries([...entries].filter(([, e]) => !e.ok).map(([k, e]) => [k, e.error])),
        invalidate: () => {
            entries.clear();
            if (reader) reader.forget();
        },
        /** Where the inventory comes from: this session, a saved snapshot, or nowhere. `at` is when a snapshot was taken. */
        async source() {
            if (standalone) {
                const snap = reader ? await reader.read() : null;
                if (!snap) return { mode: "none", standalone: true };
                return { mode: "snapshot", standalone: true, sessionId: snap.sessionId, at: Math.max(...Object.values(snap.parts).map((p) => p.at)) };
            }
            const s = getSession();
            return s && s.rpc ? { mode: "session", standalone: false, sessionId: s.sessionId || "" } : { mode: "none", standalone: false };
        },
    };
}
