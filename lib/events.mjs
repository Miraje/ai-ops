import { open, stat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { SESSION_STATE, isUuid, localDay, tick, mapLimit, dbg, shorten } from "./util.mjs";

// Incremental, read-only index over ~/.copilot/session-state/<id>/events.jsonl.
//
// Each file is consumed once from byte 0 and then only for appended bytes. Only
// the event types listed in HANDLED are JSON-parsed; the bulk of the bytes
// (usage checkpoints, binary assets, hook events, assistant messages) is skipped
// after reading ~64 bytes of the line. Prompts, command text and tool arguments
// are never stored: only names, counts, sizes, timings and token numbers.

const CHUNK = 4 * 1024 * 1024;
const MAX_LINE = 96 * 1024 * 1024;
const FALLBACK_CHARS_PER_TOKEN = 3.5;
const RECENT_N = 12;
const BIG_N = 8;
const BIG_MIN_TOKENS = 2000;
const SLOW_APPROVAL_MS = 2000;
const COLD_MIN_INPUT = 15000;
const DEFAULT_CACHE_TTL_MS = 300_000;

const HANDLED = new Set([
    "user.message",
    "assistant.turn_start",
    "assistant.turn_end",
    "assistant.message",
    "tool.execution_start",
    "tool.execution_complete",
    "permission.requested",
    "permission.completed",
    "subagent.started",
    "subagent.completed",
    "subagent.failed",
    "session.usage_record",
    "session.compaction_start",
    "session.compaction_complete",
    "session.error",
    "session.start",
    "session.resume",
    "session.model_change",
    "session.shutdown",
    "abort",
    "skill.invoked",
]);
// Their lines are large and the payload is irrelevant: type and timestamp are enough.
const LIGHT = new Set(["user.message", "assistant.turn_start", "assistant.turn_end", "assistant.message"]);
const SIG_TYPES = new Set([
    "user.message",
    "assistant.turn_start",
    "assistant.turn_end",
    "assistant.message",
    "tool.execution_start",
    "tool.execution_complete",
    "abort",
    "session.start",
    "session.resume",
    "session.shutdown",
]);

const files = new Map();
// model -> { input, cache_read, cache_write, output } in nano-AIU per token (learned from usage records)
const RATES = new Map();

const str = (v) => (typeof v === "string" ? v : "");
const num = (v) => (Number.isFinite(v) ? v : 0);

function newU() {
    return {
        calls: 0,
        userCalls: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        nano: 0,
        nanoIn: 0,
        nanoCr: 0,
        nanoCw: 0,
        nanoOut: 0,
        cold: 0,
        coldIdle: 0,
        coldTok: 0,
        coldExcessNano: 0,
        toolDefTok: 0,
        toolDefNano: 0,
        durMs: 0,
    };
}

function mergeU(a, b) {
    for (const k in a) a[k] += b[k] || 0;
}

function newState(id, path) {
    return {
        id,
        path,
        offset: 0,
        size: 0,
        mtimeMs: 0,
        inflight: null,
        firstTs: 0,
        lastTs: 0,
        lastUserTs: 0,
        sigType: "",
        sigTs: 0,
        turnOpen: false,
        turnTs: 0,
        pendingTools: new Map(),
        pendingPerms: new Map(),
        pendingSubs: new Map(),
        recent: [],
        errors: [],
        lastAbort: null,
        closed: false,
        shutdown: null,
        start: null,
        model: "",
        effort: "",
        compactions: [],
        peak: { tokens: 0, limit: 0, ts: 0 },
        lastCtx: { tokens: 0, limit: 0, ts: 0 },
        usageCalls: 0,
        lastUsageTs: 0,
        lastInput: 0,
        userMsgs: 0,
        days: new Map(),
        skills: [],
        agents: [],
        biggest: [],
        unknown: 0,
        badJson: 0,
        _b: null,
        _lo: 0,
        _hi: 0,
    };
}

function resetState(st) {
    const fresh = newState(st.id, st.path);
    for (const k of Object.keys(fresh)) if (k !== "id" && k !== "path" && k !== "inflight") st[k] = fresh[k];
}

function resetPending(st) {
    st.pendingTools.clear();
    st.pendingPerms.clear();
    st.pendingSubs.clear();
    st.turnOpen = false;
}

function bucketFor(st, ts) {
    if (st._b && ts >= st._lo && ts < st._hi) return st._b;
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    const lo = d.getTime();
    d.setDate(d.getDate() + 1);
    const hi = d.getTime();
    const key = localDay(lo);
    let b = st.days.get(key);
    if (!b) {
        b = { day: key, tools: new Map(), perms: new Map(), eff: new Map(), mdl: new Map(), u: newU(), userMsgs: 0, errors: 0, compactions: 0, peak: 0 };
        st.days.set(key, b);
    }
    st._b = b;
    st._lo = lo;
    st._hi = hi;
    return b;
}

function toolStat(b, name, srv) {
    let t = b.tools.get(name);
    if (!t) {
        t = { calls: 0, fails: 0, out: 0, outN: 0, max: 0, ms: 0, msN: 0, last: 0, srv: "" };
        b.tools.set(name, t);
    }
    if (srv && !t.srv) t.srv = srv;
    return t;
}

function permStat(b, kind) {
    let p = b.perms.get(kind);
    if (!p) {
        p = { n: 0, slow: 0, slowMs: 0, denied: 0 };
        b.perms.set(kind, p);
    }
    return p;
}

function bump(map, key, nano) {
    let e = map.get(key);
    if (!e) {
        e = { calls: 0, nano: 0 };
        map.set(key, e);
    }
    e.calls++;
    e.nano += nano;
}

function sig(st, type, ts) {
    if (!SIG_TYPES.has(type)) return;
    st.sigType = type;
    st.sigTs = ts;
}

function pushBounded(arr, item, max) {
    arr.push(item);
    if (arr.length > max) arr.splice(0, arr.length - max);
}

function noteCtx(st, b, ts, tokens, limit) {
    if (!(tokens > 0)) return;
    st.lastCtx = { tokens, limit: limit || st.lastCtx.limit, ts };
    if (tokens > st.peak.tokens) st.peak = { tokens, limit: limit || st.peak.limit, ts };
    if (tokens > b.peak) b.peak = tokens;
}

function noteRates(model, details) {
    let r = RATES.get(model);
    if (!r) {
        r = {};
        RATES.set(model, r);
    }
    for (const t of details) {
        if (t && t.batchSize > 0 && t.costPerBatch >= 0 && t.tokenType) r[t.tokenType] = t.costPerBatch / t.batchSize;
    }
    return r;
}

function applyUsage(st, ts, usage) {
    const b = bucketFor(st, ts);
    const u = b.u;
    const model = str(usage.model) || st.model || "unknown";
    const input = num(usage.inputTokens);
    const cr = num(usage.cacheReadTokens);
    const cw = num(usage.cacheWriteTokens);
    const out = num(usage.outputTokens);
    const cu = usage.copilotUsage || {};
    const details = Array.isArray(cu.tokenDetails) ? cu.tokenDetails : [];
    const rates = noteRates(model, details);

    const split = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
    for (const t of details) {
        if (t && t.tokenType in split) split[t.tokenType] += num(t.tokenCount) * (t.batchSize > 0 ? num(t.costPerBatch) / t.batchSize : 0);
    }
    const nano = num(cu.totalNanoAiu) || split.input + split.cache_read + split.cache_write + split.output;
    u.nanoIn += split.input;
    u.nanoCr += split.cache_read;
    u.nanoCw += split.cache_write;
    u.nanoOut += split.output;

    u.calls++;
    if (usage.initiator === "user") u.userCalls++;
    u.input += input;
    u.cacheRead += cr;
    u.cacheWrite += cw;
    u.output += out;
    u.reasoning += num(usage.reasoningTokens);
    u.nano += nano;
    u.durMs += num(usage.duration);

    const gap = st.lastUsageTs ? ts - st.lastUsageTs : 0;
    const ttl = (num(usage.cacheTtlSeconds) || DEFAULT_CACHE_TTL_MS / 1000) * 1000;
    const warm = !(input >= COLD_MIN_INPUT && cr < input * 0.2);
    if (st.usageCalls > 0 && !warm) {
        u.cold++;
        u.coldTok += cw;
        if (gap > ttl) u.coldIdle++;
        const rewritten = Math.min(st.lastInput, cw);
        u.coldExcessNano += rewritten * Math.max(0, num(rates.cache_write) - num(rates.cache_read));
    }

    const toolTok = num(usage.toolTokenCount);
    if (toolTok > 0) {
        u.toolDefTok += toolTok;
        u.toolDefNano += toolTok * num(warm ? rates.cache_read : rates.cache_write);
    }

    const effort = str(usage.reasoningEffort) || st.effort || "unknown";
    bump(b.eff, effort, nano);
    bump(b.mdl, model, nano);
    st.usageCalls++;
    st.lastUsageTs = ts;
    st.lastInput = input;
    if (usage.model) st.model = usage.model;
}

function apply(st, type, ts, d) {
    switch (type) {
        case "user.message": {
            st.userMsgs++;
            bucketFor(st, ts).userMsgs++;
            st.closed = false;
            st.lastUserTs = ts;
            sig(st, type, ts);
            return;
        }
        case "assistant.turn_start":
            st.turnOpen = true;
            st.turnTs = ts;
            sig(st, type, ts);
            return;
        case "assistant.turn_end":
            st.turnOpen = false;
            sig(st, type, ts);
            return;
        case "assistant.message":
            sig(st, type, ts);
            return;
        case "abort":
            resetPending(st);
            st.lastAbort = { ts, reason: str(d.reason) };
            sig(st, type, ts);
            return;

        case "tool.execution_start": {
            const name = str(d.toolName) || "?";
            if (st.pendingTools.size > 500) st.pendingTools.clear();
            st.pendingTools.set(str(d.toolCallId), { name, ts, srv: str(d.mcpServerName) });
            const t = toolStat(bucketFor(st, ts), name, str(d.mcpServerName));
            t.calls++;
            if (ts > t.last) t.last = ts;
            sig(st, type, ts);
            return;
        }
        case "tool.execution_complete": {
            const id = str(d.toolCallId);
            const p = st.pendingTools.get(id);
            if (p) st.pendingTools.delete(id);
            const m = d.toolTelemetry && d.toolTelemetry.metrics;
            if (m) noteCtx(st, bucketFor(st, ts), ts, num(m.context_current_tokens), num(m.context_token_limit));
            const ok = d.success !== false;
            let tokens = m && Number.isFinite(m.result_token_count) ? m.result_token_count : -1;
            if (tokens < 0) {
                const c = d.result && d.result.content;
                if (typeof c === "string") tokens = Math.ceil(c.length / FALLBACK_CHARS_PER_TOKEN);
            }
            if (p) {
                const t = toolStat(bucketFor(st, p.ts), p.name, p.srv);
                if (!ok) t.fails++;
                if (tokens >= 0) {
                    t.out += tokens;
                    t.outN++;
                    if (tokens > t.max) t.max = tokens;
                }
                const ms = Math.max(0, ts - p.ts);
                t.ms += ms;
                t.msN++;
                pushBounded(st.recent, { name: p.name, ts, ms, ok }, RECENT_N);
                if (tokens >= BIG_MIN_TOKENS) {
                    st.biggest.push({ tool: p.name, tokens, ts });
                    st.biggest.sort((x, y) => y.tokens - x.tokens);
                    if (st.biggest.length > BIG_N) st.biggest.length = BIG_N;
                }
            }
            sig(st, type, ts);
            return;
        }

        case "permission.requested": {
            const pr = d.permissionRequest || {};
            st.pendingPerms.set(str(d.requestId), { ts, kind: str(pr.kind) || "other" });
            return;
        }
        case "permission.completed": {
            const id = str(d.requestId);
            const p = st.pendingPerms.get(id);
            if (!p) return;
            st.pendingPerms.delete(id);
            const wait = Math.max(0, ts - p.ts);
            const e = permStat(bucketFor(st, p.ts), p.kind);
            e.n++;
            if (wait >= SLOW_APPROVAL_MS) {
                e.slow++;
                e.slowMs += wait;
            }
            const k = d.result && d.result.kind;
            if (typeof k === "string" && /den|cancel/i.test(k)) e.denied++;
            return;
        }

        case "subagent.started":
            st.pendingSubs.set(str(d.toolCallId), { name: str(d.agentName), display: str(d.agentDisplayName), model: str(d.model), ts });
            sig(st, type, ts);
            return;
        case "subagent.completed":
        case "subagent.failed": {
            const id = str(d.toolCallId);
            const p = st.pendingSubs.get(id);
            st.pendingSubs.delete(id);
            pushBounded(
                st.agents,
                { name: str(d.agentName) || (p && p.name) || "?", ts, ok: type === "subagent.completed", ms: num(d.durationMs), tokens: num(d.totalTokens), tools: num(d.totalToolCalls) },
                500,
            );
            sig(st, type, ts);
            return;
        }

        case "session.usage_record":
            if (d.usage) applyUsage(st, ts, d.usage);
            return;

        case "session.compaction_start":
            noteCtx(st, bucketFor(st, ts), ts, num(d.currentTokens), num(d.tokenLimit));
            return;
        case "session.compaction_complete": {
            const am = d.attemptMetrics || {};
            bucketFor(st, ts).compactions++;
            pushBounded(
                st.compactions,
                {
                    ts,
                    ok: d.success !== false,
                    pre: num(d.preCompactionTokens),
                    post: num(d.postCompactionTokens),
                    trigger: str(d.trigger),
                    blockMs: num(am.blockingWaitMs),
                    durMs: num(am.durationMs),
                },
                200,
            );
            return;
        }

        case "session.error":
            bucketFor(st, ts).errors++;
            pushBounded(st.errors, { ts, type: str(d.errorType), message: shorten(str(d.message), 200) }, 8);
            return;

        case "session.start":
        case "session.resume": {
            resetPending(st);
            st.closed = false;
            const c = d.context || {};
            if (type === "session.start") {
                st.start = { ts, model: str(d.selectedModel), effort: str(d.reasoningEffort), cwd: str(c.cwd), branch: str(c.branch), version: str(d.copilotVersion) };
            }
            if (d.selectedModel) st.model = d.selectedModel;
            if (d.reasoningEffort) st.effort = d.reasoningEffort;
            sig(st, type, ts);
            return;
        }
        case "session.model_change":
            if (d.newModel) st.model = d.newModel;
            if (d.reasoningEffort) st.effort = d.reasoningEffort;
            return;
        case "session.shutdown":
            resetPending(st);
            st.closed = true;
            st.shutdown = { ts, type: str(d.shutdownType) };
            sig(st, type, ts);
            return;

        case "skill.invoked": {
            const name = str(d.name);
            if (!name) return;
            const last = st.skills[st.skills.length - 1];
            if (last && last.name === name && last.turn === d.invokedAtTurn) return;
            pushBounded(st.skills, { name, ts, source: str(d.source), trigger: str(d.trigger), turn: d.invokedAtTurn }, 500);
            return;
        }
    }
}

function handleLine(st, buf, a, b) {
    if (b - a < 24) return;
    const head = buf.toString("latin1", a, a + 64 < b ? a + 64 : b);
    if (!head.startsWith('{"type":"')) {
        st.unknown++;
        return;
    }
    const q = head.indexOf('"', 9);
    if (q < 0) {
        st.unknown++;
        return;
    }
    const type = head.slice(9, q);
    if (!HANDLED.has(type)) return;

    const from = b - 220 > a ? b - 220 : a;
    const tail = buf.toString("latin1", from, b);
    const ti = tail.lastIndexOf('"timestamp":"');
    let ts = ti >= 0 ? Date.parse(tail.slice(ti + 13, ti + 37)) : NaN;
    if (!Number.isFinite(ts)) ts = st.lastTs || st.mtimeMs;
    if (!st.firstTs) st.firstTs = ts;
    st.lastTs = ts;

    let d = null;
    if (!LIGHT.has(type)) {
        try {
            d = JSON.parse(buf.toString("utf8", a, b)).data || {};
        } catch {
            st.badJson++;
            return;
        }
    }
    apply(st, type, ts, d);
}

async function consume(st) {
    const fh = await open(st.path, "r");
    try {
        const info = await fh.stat();
        if (info.size < st.offset) resetState(st);
        st.size = info.size;
        st.mtimeMs = info.mtimeMs;
        let pos = st.offset;
        if (pos >= info.size) return;
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, info.size - pos));
        let carry = null;
        let skipping = false;
        let chunks = 0;
        while (pos < info.size) {
            const want = Math.min(buf.length, info.size - pos);
            const { bytesRead } = await fh.read(buf, 0, want, pos);
            if (!bytesRead) break;
            pos += bytesRead;
            let data = buf.subarray(0, bytesRead);
            if (skipping) {
                const nl = data.indexOf(10);
                if (nl < 0) continue;
                data = data.subarray(nl + 1);
                skipping = false;
            }
            if (carry) {
                data = Buffer.concat([carry, data]);
                carry = null;
            }
            let start = 0;
            for (;;) {
                const nl = data.indexOf(10, start);
                if (nl < 0) break;
                handleLine(st, data, start, nl);
                start = nl + 1;
            }
            if (start < data.length) {
                if (data.length - start > MAX_LINE) skipping = true;
                else carry = Buffer.from(data.subarray(start));
            }
            if (++chunks % 2 === 0) await tick();
        }
        st.offset = skipping ? pos : pos - (carry ? carry.length : 0);
    } finally {
        await fh.close();
    }
}

export function refreshFile(id) {
    let st = files.get(id);
    if (!st) {
        st = newState(id, join(SESSION_STATE, id, "events.jsonl"));
        files.set(id, st);
    }
    if (st.inflight) return st.inflight;
    st.inflight = consume(st)
        .catch((e) => {
            if (e && e.code === "ENOENT") files.delete(id);
            else dbg("index", id.slice(0, 8), e);
        })
        .finally(() => {
            st.inflight = null;
        });
    return st.inflight;
}

let listing = { at: 0, items: [] };

export async function listEventFiles(maxAgeMs = 2000) {
    const now = Date.now();
    if (now - listing.at < maxAgeMs) return listing.items;
    let ids;
    try {
        ids = (await readdir(SESSION_STATE)).filter(isUuid);
    } catch {
        return [];
    }
    const items = [];
    await mapLimit(ids, 32, async (id) => {
        try {
            const s = await stat(join(SESSION_STATE, id, "events.jsonl"));
            items.push({ id, size: s.size, mtimeMs: s.mtimeMs });
        } catch {
            /* session without an event log */
        }
    });
    listing = { at: Date.now(), items };
    return items;
}

const behind = (item) => {
    const st = files.get(item.id);
    return !st || st.offset < item.size;
};

/** Brings every recently written (or live) session up to date. Cheap when nothing changed. */
export async function refreshHot(liveIds, hotMs = 48 * 3600 * 1000) {
    const items = await listEventFiles(1500);
    const cutoff = Date.now() - hotMs;
    const hot = items.filter((i) => (i.mtimeMs >= cutoff || liveIds.has(i.id)) && (behind(i) || files.get(i.id)?.inflight));
    await mapLimit(hot, 4, (i) => refreshFile(i.id));
}

const progress = { running: false, done: 0, total: 0, ms: 0 };
let scan = null;

export const indexProgress = () => ({ ...progress });

/** Indexes every session whose log was written since `sinceMs` (0 = everything). Newest files first. */
export function refreshAll(sinceMs = 0) {
    if (scan) return scan;
    scan = (async () => {
        const t0 = Date.now();
        const items = (await listEventFiles(0))
            .filter((i) => (!sinceMs || i.mtimeMs >= sinceMs) && behind(i))
            .sort((x, y) => y.mtimeMs - x.mtimeMs);
        progress.running = true;
        progress.done = 0;
        progress.total = items.length;
        await mapLimit(items, 3, async (i) => {
            await refreshFile(i.id);
            progress.done++;
            await tick();
        });
        progress.ms = Date.now() - t0;
    })()
        .catch((e) => dbg("refreshAll", e))
        .finally(() => {
            progress.running = false;
            scan = null;
        });
    return scan;
}

export function coverage(sinceMs = 0) {
    const items = listing.items.filter((i) => !sinceMs || i.mtimeMs >= sinceMs);
    let indexed = 0;
    for (const i of items) if (!behind(i)) indexed++;
    return { indexed, total: items.length };
}

export const getState = (id) => files.get(id) || null;
export const allStates = () => [...files.values()];

/** Snapshot used to derive an agent's live status. */
export function liveView(st) {
    return {
        lastTs: st.lastTs,
        lastUserTs: st.lastUserTs,
        sigType: st.sigType,
        sigTs: st.sigTs,
        turnOpen: st.turnOpen,
        turnTs: st.turnTs,
        closed: st.closed,
        shutdown: st.shutdown,
        lastAbort: st.lastAbort,
        model: st.model,
        effort: st.effort,
        pendingTools: [...st.pendingTools.values()].map((p) => ({ name: p.name, ts: p.ts })),
        pendingPerms: [...st.pendingPerms.values()].map((p) => ({ kind: p.kind, ts: p.ts })),
        pendingSubs: [...st.pendingSubs.values()].map((p) => ({ name: p.name, display: p.display, model: p.model, ts: p.ts })),
        recent: st.recent.slice(),
        errors: st.errors.slice(-3),
        lastCtx: st.lastCtx,
        userMsgs: st.userMsgs,
    };
}

export function sessionTotals(st) {
    const u = newU();
    for (const b of st.days.values()) mergeU(u, b.u);
    return u;
}

/**
 * Roll-up across sessions for the local days since `sinceMs` (0 = all time).
 * Everything returned is plain JSON.
 */
export function aggregate({ sinceMs = 0, sessionId = "" } = {}) {
    const sinceDay = sinceMs > 0 ? localDay(sinceMs) : "";
    const tools = new Map();
    const total = newU();
    const daily = new Map();
    const perms = new Map();
    const eff = new Map();
    const mdl = new Map();
    const skills = new Map();
    const agents = new Map();
    const sessions = [];
    let biggest = [];
    let userMsgs = 0;
    let errors = 0;
    let compactions = 0;

    for (const st of files.values()) {
        if (sessionId && st.id !== sessionId) continue;
        const su = newU();
        let any = false;
        let peak = 0;
        let sErrors = 0;
        let sCompactions = 0;
        let sUserMsgs = 0;
        let slowMs = 0;
        let slowN = 0;
        for (const [day, b] of st.days) {
            if (sinceDay && day < sinceDay) continue;
            any = true;
            mergeU(total, b.u);
            mergeU(su, b.u);
            userMsgs += b.userMsgs;
            sUserMsgs += b.userMsgs;
            errors += b.errors;
            sErrors += b.errors;
            compactions += b.compactions;
            sCompactions += b.compactions;
            if (b.peak > peak) peak = b.peak;

            let d = daily.get(day);
            if (!d) {
                d = { day, calls: 0, nano: 0, userMsgs: 0, cold: 0, coldExcessNano: 0, toolDefNano: 0 };
                daily.set(day, d);
            }
            d.calls += b.u.calls;
            d.nano += b.u.nano;
            d.userMsgs += b.userMsgs;
            d.cold += b.u.cold;
            d.coldExcessNano += b.u.coldExcessNano;
            d.toolDefNano += b.u.toolDefNano;

            for (const [name, t] of b.tools) {
                let g = tools.get(name);
                if (!g) {
                    g = { name, srv: "", calls: 0, fails: 0, out: 0, outN: 0, max: 0, ms: 0, msN: 0, last: 0, sess: new Set() };
                    tools.set(name, g);
                }
                if (t.srv && !g.srv) g.srv = t.srv;
                g.calls += t.calls;
                g.fails += t.fails;
                g.out += t.out;
                g.outN += t.outN;
                g.ms += t.ms;
                g.msN += t.msN;
                if (t.max > g.max) g.max = t.max;
                if (t.last > g.last) g.last = t.last;
                if (t.calls) g.sess.add(st.id);
            }
            for (const [kind, p] of b.perms) {
                let g = perms.get(kind);
                if (!g) {
                    g = { kind, n: 0, slow: 0, slowMs: 0, denied: 0 };
                    perms.set(kind, g);
                }
                g.n += p.n;
                g.slow += p.slow;
                g.slowMs += p.slowMs;
                g.denied += p.denied;
                slowMs += p.slowMs;
                slowN += p.slow;
            }
            for (const [k, e] of b.eff) {
                const g = eff.get(k) || { calls: 0, nano: 0 };
                g.calls += e.calls;
                g.nano += e.nano;
                eff.set(k, g);
            }
            for (const [k, e] of b.mdl) {
                const g = mdl.get(k) || { calls: 0, nano: 0 };
                g.calls += e.calls;
                g.nano += e.nano;
                mdl.set(k, g);
            }
        }
        if (!any && !sessionId) continue;
        const lo = sinceMs || 0;
        for (const s of st.skills) {
            if (s.ts < lo) continue;
            const g = skills.get(s.name) || { name: s.name, uses: 0, last: 0, source: s.source, user: 0, sess: new Set() };
            g.uses++;
            if (s.trigger === "user-invoked") g.user++;
            if (s.ts > g.last) g.last = s.ts;
            g.sess.add(st.id);
            skills.set(s.name, g);
        }
        for (const a of st.agents) {
            if (a.ts < lo) continue;
            const g = agents.get(a.name) || { name: a.name, runs: 0, failed: 0, ms: 0, tokens: 0, tools: 0, last: 0 };
            g.runs++;
            if (!a.ok) g.failed++;
            g.ms += a.ms;
            g.tokens += a.tokens;
            g.tools += a.tools;
            if (a.ts > g.last) g.last = a.ts;
            agents.set(a.name, g);
        }
        for (const x of st.biggest) if (x.ts >= lo) biggest.push({ ...x, session: st.id });
        const comp = st.compactions.filter((c) => c.ts >= lo);
        sessions.push({
            id: st.id,
            first: st.firstTs,
            last: st.lastTs,
            model: st.model,
            effort: st.effort,
            userMsgs: sUserMsgs,
            calls: su.calls,
            nano: su.nano,
            cold: su.cold,
            coldIdle: su.coldIdle,
            coldExcessNano: su.coldExcessNano,
            cacheHit: su.input ? su.cacheRead / su.input : 0,
            peakTokens: peak,
            limit: st.peak.limit || st.lastCtx.limit,
            compactions: sCompactions,
            blockMs: comp.reduce((s, c) => s + c.blockMs, 0),
            errors: sErrors,
            slowApprovals: slowN,
            slowApprovalMs: slowMs,
        });
    }
    biggest.sort((x, y) => y.tokens - x.tokens);
    biggest = biggest.slice(0, 10);

    const toolList = [...tools.values()].map((g) => ({
        name: g.name,
        srv: g.srv,
        calls: g.calls,
        fails: g.fails,
        outTokens: g.out,
        avgOut: g.outN ? g.out / g.outN : 0,
        maxOut: g.max,
        avgMs: g.msN ? g.ms / g.msN : 0,
        last: g.last,
        sessions: g.sess.size,
    }));
    return {
        total,
        tools: toolList,
        daily: [...daily.values()].sort((x, y) => (x.day < y.day ? -1 : 1)),
        perms: [...perms.values()].sort((x, y) => y.n - x.n),
        byEffort: Object.fromEntries(eff),
        byModel: Object.fromEntries(mdl),
        skills: [...skills.values()].map((g) => ({ name: g.name, uses: g.uses, userInvoked: g.user, last: g.last, source: g.source, sessions: g.sess.size })),
        agents: [...agents.values()],
        biggest,
        sessions,
        userMsgs,
        errors,
        compactions,
    };
}
