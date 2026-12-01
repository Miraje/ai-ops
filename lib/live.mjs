import { readFile, writeFile, rename, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { ARTIFACTS_DIR, COPILOT_HOME, dbg, parseMs, shorten } from "./util.mjs";
import { createCleanup, inspectInstruction, inspectMcp, inspectSkill, mcpConfig } from "./cleanup.mjs";
import { defaultRoots, safeText, skillRid, tilde } from "./removable.mjs";

// Data that only the session hosting this extension can provide (session.rpc.*).
// Every call is time-boxed, cached and failure-tolerant: a missing answer degrades
// one panel, never the whole dashboard. Tool/skill descriptions, instruction contents and
// task prompts are reduced to sizes and names right here and never leave this module.
//
// The inventory (tools, MCP servers, skills, agents, instruction files) is also saved to a snapshot
// file whenever it is read from a live session. The standalone dashboard, which has no session,
// reads that file.
//
// This module is also the only place that changes anything. It switches a skill, an MCP server or an
// instruction file on or off for the hosting session (that one session only), and it hosts the bin
// (cleanup.mjs), which moves skills, MCP servers and instruction files off the disk and back.

const RPC_TIMEOUT_MS = 4000;
const ACT_TIMEOUT_MS = 10_000;
const RETRY_MS = 3000;
const TTL = { tools: 20_000, mcp: 10_000, skills: 60_000, agents: 60_000, tasks: 2_000, instructions: 30_000 };
const SKILL_MARKUP_CHARS = 60;
const CHARS_PER_TOKEN = 3.5;
const SNAPSHOT_KEYS = ["tools", "mcp", "skills", "agents", "instructions"];
const TOGGLE_VERSION = 1;
const TOGGLE_MAX_SESSIONS = 30;
const TOGGLE_MAX_IDS = 200;
const ID_MAX = 300;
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

/** What a row may offer: whether it can be removed (and if not, why), and whether it is already gone from disk. */
const flagsOf = (i) => ({ removable: !!i.ok, why: i.ok ? "" : safeText(i.why, 120), gone: !!i.gone, shared: !!i.shared });
const checked = (promise) => promise.catch(() => ({ ok: false, why: "Could not check this item" }));

async function fetchMcp(s, roots) {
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
    const cfg = await mcpConfig(roots);
    return [...servers.values()].map((e) => ({ ...e, ...flagsOf(inspectMcp(e, cfg)) }));
}

async function compactSkills(res, roots) {
    return Promise.all(
        ((res && res.skills) || []).map(async (k) => ({
            name: String(k.name || ""),
            source: String(k.source || ""),
            enabled: k.enabled !== false,
            userInvocable: !!k.userInvocable,
            tokens: Math.ceil((String(k.name || "").length + String(k.description || "").length + SKILL_MARKUP_CHARS) / CHARS_PER_TOKEN),
            rid: typeof k.path === "string" && k.path ? skillRid(k.path) : "",
            ...flagsOf(await checked(inspectSkill(k, roots))),
        })),
    );
}

function compactAgents(res) {
    return ((res && res.agents) || []).map((a) => ({
        name: String(a.name || ""),
        source: String(a.source || ""),
        toolsN: Array.isArray(a.tools) ? a.tools.length : null,
        model: String(a.model || ""),
    }));
}

const HOME = homedir();

/** Instruction files reduced to where they live and how big they are; their text is dropped here. */
async function compactInstructions(res, roots) {
    const out = [];
    for (const i of (res && res.sources) || []) {
        const id = String((i && i.id) || "");
        if (!id || id.length > ID_MAX) continue;
        out.push({
            name: shorten(String(i.label || id), 120),
            id,
            path: shorten(tilde(String(i.sourcePath || ""), roots.home), 200),
            type: String(i.type || ""),
            location: String(i.location || ""),
            applyTo: Array.isArray(i.applyTo) ? i.applyTo.filter((x) => typeof x === "string").slice(0, 6).map((x) => shorten(x, 80)) : [],
            startsOff: !!i.defaultDisabled,
            tokens: Math.ceil(String(i.content || "").length / CHARS_PER_TOKEN),
            ...flagsOf(await checked(inspectInstruction(i, roots))),
        });
    }
    return out;
}

/** Skill, MCP server and instruction ids come from the browser; this is the one shape check they all share. */
export const validId = (v) => typeof v === "string" && v.length > 0 && v.length <= ID_MAX && !/[\u0000-\u001f]/.test(v);

/** `code` tells the HTTP layer what went wrong: "no-session", "unknown", "locked" or "failed". */
export class ToggleError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

/**
 * Copilot cannot tell an extension which instruction files are switched off for a session, so the
 * ones switched off from here are remembered in a small file, per session. Only ids are stored.
 */
function createToggleStore(file) {
    let chain = Promise.resolve();

    async function read() {
        try {
            const raw = JSON.parse(await readFile(file, "utf8"));
            if (raw && raw.v === TOGGLE_VERSION && raw.sessions && typeof raw.sessions === "object") return raw.sessions;
        } catch {
            /* nothing saved yet */
        }
        return {};
    }

    const clean = (ids) => [...new Set((Array.isArray(ids) ? ids : []).filter(validId))].slice(0, TOGGLE_MAX_IDS);

    async function write(sessionId, ids) {
        const sessions = await read();
        const next = clean(ids);
        if (next.length) sessions[sessionId] = { at: Date.now(), instructionsOff: next };
        else delete sessions[sessionId];
        const keep = Object.entries(sessions)
            .sort((a, b) => ((b[1] && b[1].at) || 0) - ((a[1] && a[1].at) || 0))
            .slice(0, TOGGLE_MAX_SESSIONS);
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify({ v: TOGGLE_VERSION, sessions: Object.fromEntries(keep) }), { mode: 0o600 });
        await rename(tmp, file);
    }

    return {
        async off(sessionId) {
            const rec = sessionId ? (await read())[sessionId] : null;
            return rec ? clean(rec.instructionsOff) : [];
        },
        set(sessionId, ids) {
            const run = chain.catch(() => {}).then(() => write(sessionId, ids));
            chain = run;
            return run;
        },
    };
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
 * With `standalone`, there is never a session: the inventory comes from the snapshot file instead,
 * and nothing can be switched or removed. `stateFile` remembers which instruction files were switched off.
 * `roots` says where personal skills, the MCP config and the bin live; tests point it at a temporary folder.
 */
export function createLive(getSession, { snapshotFile = "", stateFile = "", standalone = false, roots = defaultRoots({ home: HOME, copilotHome: COPILOT_HOME, artifacts: ARTIFACTS_DIR }) } = {}) {
    const entries = new Map();
    const inflight = new Map();
    const remember = snapshotFile && !standalone ? createSnapshotWriter(snapshotFile) : null;
    const reader = snapshotFile && standalone ? createSnapshotReader(snapshotFile) : null;
    const store = stateFile ? createToggleStore(stateFile) : null;
    // Bumped whenever cached answers are dropped, so a request that started earlier cannot put stale data back.
    let epoch = 0;

    const fromSnapshot = async (key) => {
        const snap = reader ? await reader.read() : null;
        return snap && snap.parts[key] ? snap.parts[key].value : null;
    };

    // `retryWhen(value)` marks an answer that is only a momentary state, to be asked for again soon.
    function get(key, ttl, fn, retryWhen) {
        if (standalone) return SNAPSHOT_KEYS.includes(key) ? fromSnapshot(key) : Promise.resolve(null);
        const e = entries.get(key);
        const now = Date.now();
        if (e && now - e.at < (e.ok && !e.retry ? ttl : RETRY_MS)) return Promise.resolve(e.value);
        if (inflight.has(key)) return inflight.get(key);
        const s = getSession();
        if (!s || !s.rpc) return Promise.resolve(e ? e.value : null);
        const ep = epoch;
        const p = timed(Promise.resolve().then(() => fn(s)), RPC_TIMEOUT_MS, key)
            .then((value) => {
                if (ep === epoch) {
                    entries.set(key, { at: Date.now(), ok: true, retry: !!(retryWhen && retryWhen(value)), value, error: "" });
                    if (remember) remember(s.sessionId, key, value);
                }
                return value;
            })
            .catch((err) => {
                const msg = shorten(String((err && err.message) || err), 200);
                dbg("rpc", key, msg);
                if (ep === epoch) entries.set(key, { at: Date.now(), ok: false, value: e ? e.value : null, error: msg });
                return e ? e.value : null;
            })
            .finally(() => {
                if (inflight.get(key) === p) inflight.delete(key);
            });
        inflight.set(key, p);
        return p;
    }

    // Copilot empties its list of tools whenever skills or MCP servers change and fills it in again with the next
    // model request. Asking it to rebuild the list sooner returns a list without the "loaded on demand" marks,
    // which would make every loaded/deferred figure wrong, so the last list it reported stays on screen, flagged stale.
    let lastTools = null;
    let toolsStale = false;
    let toolsSig = "";

    const tools = () =>
        get(
            "tools",
            TTL.tools,
            async (s) => {
                const list = compactTools(await s.rpc.tools.getCurrentMetadata());
                const sid = s.sessionId || "";
                const sig = `${list.length} tools, ${list.filter((t) => t.deferred).length} on demand`;
                if (sig !== toolsSig) {
                    toolsSig = sig;
                    dbg("tool list", sig);
                }
                if (list.length) {
                    lastTools = { sid, list };
                    toolsStale = false;
                    return list;
                }
                toolsStale = !!(lastTools && lastTools.sid === sid);
                return toolsStale ? lastTools.list : list;
            },
            (value) => toolsStale || (Array.isArray(value) && !value.length),
        );
    const mcp = () => get("mcp", TTL.mcp, (s) => fetchMcp(s, roots));
    const skills = () => get("skills", TTL.skills, async (s) => compactSkills(await s.rpc.skills.list(), roots));
    const agents = () => get("agents", TTL.agents, async (s) => compactAgents(await s.rpc.agent.list({ includeBuiltInAgents: true })));
    const tasks = () => get("tasks", TTL.tasks, async (s) => compactTasks(await s.rpc.tasks.list()));
    const instructions = () => get("instructions", TTL.instructions, async (s) => compactInstructions(await s.rpc.instructions.getSources(), roots));

    function forget(...keys) {
        epoch++;
        for (const k of keys) {
            entries.delete(k);
            inflight.delete(k);
        }
    }

    /** Where the inventory comes from: this session, a saved snapshot, or nowhere. `at` is when a snapshot was taken. */
    async function source() {
        if (standalone) {
            const snap = reader ? await reader.read() : null;
            if (!snap) return { mode: "none", standalone: true };
            return { mode: "snapshot", standalone: true, sessionId: snap.sessionId, at: Math.max(...Object.values(snap.parts).map((p) => p.at)) };
        }
        const s = getSession();
        return s && s.rpc ? { mode: "session", standalone: false, sessionId: s.sessionId || "" } : { mode: "none", standalone: false };
    }

    // ---- Switching things on and off (this session only) ------------------------------------

    // One change at a time: a quick series of clicks must not interleave their read-modify-write steps.
    let queue = Promise.resolve();
    const serial = (fn) => {
        const run = queue.catch(() => {}).then(fn);
        queue = run;
        return run;
    };

    function hostSession() {
        const s = standalone ? null : getSession();
        if (!s || !s.rpc) {
            throw new ToggleError("no-session", standalone ? "Switches only work inside the Copilot app, where this dashboard is attached to a session." : "The session is not ready yet.");
        }
        return s;
    }

    async function call(label, fn) {
        try {
            return await timed(Promise.resolve().then(fn), ACT_TIMEOUT_MS, label);
        } catch (e) {
            throw new ToggleError("failed", shorten(String((e && e.message) || e), 200));
        }
    }

    /** Runs a skill/MCP change, then re-reads the item: a call that errors but left the item as asked still counts. */
    async function flip({ label, apply, forgetKeys, read, find, enabled, what }) {
        const s = hostSession();
        if (!((await read()) || []).some(find)) throw new ToggleError("unknown", `Unknown ${what}`);
        let failure = null;
        try {
            await call(label, () => apply(s));
        } catch (e) {
            failure = e;
        }
        forget(...forgetKeys);
        const now = ((await read()) || []).find(find);
        const effective = now ? now.enabled : null;
        if (failure && effective !== enabled) throw failure;
        return { effective };
    }

    const setSkill = (name, enabled) =>
        serial(() =>
            flip({
                label: "skills",
                what: "skill",
                read: skills,
                find: (k) => k.name === name,
                forgetKeys: ["skills", "tools"],
                enabled,
                apply: (s) => (enabled ? s.rpc.skills.enable({ name }) : s.rpc.skills.disable({ name })),
            }),
        );

    const setMcp = (name, enabled) =>
        serial(() =>
            flip({
                label: "mcp",
                what: "MCP server",
                read: mcp,
                find: (m) => m.name === name,
                forgetKeys: ["mcp", "tools"],
                enabled,
                apply: (s) => (enabled ? s.rpc.mcp.enable({ serverName: name }) : s.rpc.mcp.disable({ serverName: name })),
            }),
        );

    // The session takes the full list of excluded instruction files each time. Files that start switched
    // off are always included, so changing one file never turns another one back on.
    const exclusions = (off, list) => [...new Set([...off, ...list.filter((i) => i.startsOff).map((i) => i.id)])];

    async function applyInstructions(s, off, list) {
        const res = await call("instructions", () => s.rpc.options.update({ disabledInstructionSources: exclusions(off, list) }));
        if (res && res.success === false) throw new ToggleError("failed", "Copilot did not accept the change.");
        forget("instructions");
    }

    const setInstruction = (id, enabled) =>
        serial(async () => {
            const s = hostSession();
            if (!store) throw new ToggleError("failed", "There is nowhere to remember which files are switched off.");
            const list = await instructions();
            if (!list) throw new ToggleError("failed", "The instruction files could not be read just now. Try again in a moment.");
            const entry = list.find((i) => i.id === id);
            const prev = await store.off(s.sessionId);
            if (!entry && !prev.includes(id)) throw new ToggleError("unknown", "Unknown instruction file");
            if (entry && entry.startsOff) throw new ToggleError("locked", "This file starts switched off. Turn it on from the app's Customize panel.");
            const next = enabled ? prev.filter((x) => x !== id) : prev.includes(id) ? prev : [...prev, id];
            await store.set(s.sessionId, next);
            try {
                await applyInstructions(s, next, list);
            } catch (e) {
                await store.set(s.sessionId, prev).catch(() => {});
                throw e;
            }
            return { effective: null };
        });

    /** Instruction files with their switch state; `null` when no list is known. */
    async function instructionState() {
        const [list, src] = await Promise.all([instructions(), source()]);
        if (!list) return null;
        const off = new Set(store && src.sessionId ? await store.off(src.sessionId) : []);
        const rows = list.map((i) => ({ ...i, enabled: !i.startsOff && !off.has(i.id) }));
        for (const id of off) {
            if (!list.some((i) => i.id === id)) rows.push({ name: id, id, path: "", type: "", location: "", applyTo: [], startsOff: false, tokens: 0, enabled: false, unlisted: true });
        }
        return rows;
    }

    /** After a restart the session may have forgotten the instruction switches; put back the ones remembered for it. */
    function restore() {
        const s = standalone ? null : getSession();
        if (!s || !s.rpc || !s.sessionId || !store) return Promise.resolve(false);
        return serial(async () => {
            const off = await store.off(s.sessionId);
            if (!off.length) return false;
            const list = await instructions();
            if (!list) return false;
            await applyInstructions(s, off, list);
            return true;
        });
    }

    // ---- Cleaning up: moving skills, MCP servers and instruction files to the bin and back (cleanup.mjs) ----

    const canWrite = () => {
        const s = standalone ? null : getSession();
        return !!(s && s.rpc);
    };

    // Copilot's own list, never the cached one, cut down to what the safety rules look at.
    async function fresh(kind) {
        const s = hostSession();
        if (kind === "skills") {
            const res = await call("skills", () => s.rpc.skills.list());
            return ((res && res.skills) || []).map((k) => ({ name: k.name, source: k.source, path: k.path }));
        }
        if (kind === "instructions") {
            const res = await call("instructions", () => s.rpc.instructions.getSources());
            return ((res && res.sources) || []).map((i) => ({ id: i.id, label: i.label, sourcePath: i.sourcePath, type: i.type, location: i.location }));
        }
        const res = await call("mcp", () => s.rpc.mcp.listConfigured());
        return ((res && res.servers) || []).map((m) => ({ name: m.name, source: m.source }));
    }

    // Asks the session to read its skills again without losing which ones this session had switched on or off.
    async function reloadSkills(s) {
        const states = async () => new Map((((await call("skills", () => s.rpc.skills.list())) || {}).skills || []).map((k) => [k.name, k.enabled !== false]));
        const before = await states();
        await call("skills", () => s.rpc.skills.reload());
        const after = await states();
        let failed = 0;
        for (const [name, on] of before) {
            if (!after.has(name) || after.get(name) === on) continue;
            try {
                await call("skills", () => (on ? s.rpc.skills.enable({ name }) : s.rpc.skills.disable({ name })));
            } catch {
                failed++;
            }
        }
        return failed;
    }

    // The switches remembered for this session must not keep pointing at instruction files that were just removed.
    async function forgetInstructions(s, ids) {
        const prev = store && s.sessionId ? await store.off(s.sessionId) : [];
        const next = prev.filter((id) => !ids.includes(id));
        if (next.length === prev.length) return;
        await store.set(s.sessionId, next);
        try {
            forget("instructions");
            const list = await instructions();
            if (!list) throw new ToggleError("failed", "The instruction files could not be read.");
            await applyInstructions(s, next, list);
        } catch (e) {
            await store.set(s.sessionId, prev).catch(() => {});
            throw e;
        }
    }

    // Runs inside the exclusive section, so it must never call `serial`. Every step reports for itself.
    async function changed({ action, kinds, instructionIds = [] }) {
        const s = hostSession();
        const notes = [];
        const step = async (what, note, fn) => {
            try {
                await fn();
            } catch (e) {
                dbg("reload", what, e);
                notes.push(note);
            }
        };
        if (kinds.includes("skill")) {
            let failed = 0;
            await step("skills", "Copilot could not reload its skills, so this session may keep listing them until it restarts.", async () => {
                failed = await reloadSkills(s);
            });
            if (failed) notes.push("Some skills may be switched on or off differently than before — check the Skills card.");
        }
        if (kinds.includes("instruction")) {
            await step("instructions", "Copilot could not reload its instruction files, so this session may keep using them until it restarts.", () => call("instructions", () => s.rpc.instructions.reload()));
            if (instructionIds.length) await step("instruction switches", "The switches this dashboard remembers for removed instruction files could not be cleaned up.", () => forgetInstructions(s, instructionIds));
        }
        if (kinds.includes("mcp")) {
            notes.push(action === "restore" ? "A restored MCP server is loaded when a session starts." : "MCP servers that are already connected stay connected until the session restarts; switch them off in the MCP servers card to stop using them now.");
        }
        forget("skills", "instructions", "mcp", "tools");
        return notes;
    }

    const cleanup = createCleanup({ roots, fresh, exclusive: serial, changed, canWrite, scope: () => (getSession() && getSession().sessionId) || null });

    return {
        tools,
        mcp,
        skills,
        agents,
        tasks,
        instructions,
        instructionState,
        source,
        forget,
        setSkill,
        setMcp,
        setInstruction,
        restore,
        /** Cleaning up: plan what would move, apply a confirmed plan, and list the bin. */
        planCleanup: cleanup.plan,
        applyCleanup: cleanup.apply,
        bin: cleanup.bin,
        /** How much is in the bin; read-only and cheap, safe to ask on every refresh. */
        binSummary: () => cleanup.summary().catch(() => ({ count: 0, bytes: 0 })),
        /** True while the tool list shown is the last one Copilot reported, because it is rebuilding the list. */
        toolsStale: () => toolsStale,
        /** Only the session that hosts the dashboard can change itself; a standalone dashboard cannot. */
        canToggle: canWrite,
        canRemove: canWrite,
        /** Errors of the most recent attempt per RPC, for the diagnostics panel. */
        errors: () => Object.fromEntries([...entries].filter(([, e]) => !e.ok).map(([k, e]) => [k, e.error])),
        invalidate: () => {
            epoch++;
            entries.clear();
            inflight.clear();
            if (reader) reader.forget();
        },
    };
}

