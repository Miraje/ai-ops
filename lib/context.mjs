import { all, dbStatus, openDb } from "./db.mjs";
import { windowStartMs, localDay, fmtTok, shorten } from "./util.mjs";
import * as ev from "./events.mjs";
import { getAgents, resolveTitles } from "./agents.mjs";

const INDEX_WAIT_MS = 900;
const COMPACT_AT_PCT = 80;
const SERIES_POINTS = 120;
const FALLBACK_CHARS_PER_TOKEN = 2.7;
const MIN_CHARS_PER_TOKEN = 1.5;
const MAX_CHARS_PER_TOKEN = 6;
const SEV_RANK = { high: 0, medium: 1, low: 2, info: 3 };

const aiu = (nano) => (Number.isFinite(nano) ? nano / 1e9 : 0);
const share = (a, b) => (b > 0 ? (a / b) * 100 : 0);
const round1 = (n) => Math.round(n * 10) / 10;
const fmtAiu = (n) => (n >= 100 ? Math.round(n).toLocaleString("en-US") : n.toFixed(1));
const plural = (n, one, many = one + "s") => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const windowLabel = (days) => (days === 1 ? "the last 24 hours" : days > 0 ? `the last ${days} days` : "all recorded history");

function fillDays(daily, sinceMs) {
    if (!daily.length) return [];
    const byDay = new Map(daily.map((d) => [d.day, d]));
    const start = sinceMs > 0 ? new Date(sinceMs) : new Date(`${daily[0].day}T00:00:00`);
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(0, 0, 0, 0);
    const out = [];
    for (let d = start, n = 0; d <= end && n < 400; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1), n++) {
        const key = localDay(d.getTime());
        const x = byDay.get(key);
        out.push({
            day: key,
            calls: x ? x.calls : 0,
            aiu: x ? aiu(x.nano) : 0,
            userMsgs: x ? x.userMsgs : 0,
            coldAiu: x ? aiu(x.coldExcessNano) : 0,
            toolDefAiu: x ? aiu(x.toolDefNano) : 0,
        });
    }
    return out;
}

function buildBudget(id, titleOf) {
    if (!id) return null;
    const row = all("session", "SELECT * FROM sessions WHERE id = ?", [id])[0];
    const st = ev.getState(id);
    const limit = (row && row.context_input_token_limit) || (st && (st.peak.limit || st.lastCtx.limit)) || 0;
    const current = (row && row.context_current_tokens) || (st && st.lastCtx.tokens) || 0;
    if (!limit && !current) return { sessionId: id, title: titleOf.get(id) || id.slice(0, 8), available: false };
    const system = (row && row.context_system_tokens) || 0;
    const tools = (row && row.context_tool_definitions_tokens) || 0;
    const conversation = (row && row.context_conversation_tokens) || 0;

    const rows = all("ctx", "SELECT ts_ms, current_tokens FROM session_context_usage WHERE session_id = ? ORDER BY ts_ms", [id]);
    const step = Math.max(1, Math.ceil(rows.length / SERIES_POINTS));
    const series = [];
    for (let i = 0; i < rows.length; i += step) series.push({ t: rows[i].ts_ms, v: rows[i].current_tokens });
    if (rows.length && (rows.length - 1) % step !== 0) series.push({ t: rows[rows.length - 1].ts_ms, v: rows[rows.length - 1].current_tokens });

    return {
        sessionId: id,
        title: titleOf.get(id) || (row && row.title) || id.slice(0, 8),
        available: true,
        limit,
        current,
        pct: round1(share(current, limit)),
        system,
        tools,
        conversation,
        free: Math.max(0, limit - current),
        fixed: system + tools,
        fixedPct: round1(share(system + tools, limit)),
        compactAtPct: COMPACT_AT_PCT,
        hasBreakdown: system + tools + conversation > 0,
        series,
    };
}

function buildTools({ offered, mcp, agg, exactToolTokens, stale = false }) {
    const usage = new Map(agg.tools.map((t) => [t.name, t]));
    const matched = new Set();
    const loadedBytes = offered.filter((t) => !t.deferred).reduce((s, t) => s + t.bytes, 0);
    const rawRatio = exactToolTokens > 0 && loadedBytes > 0 ? loadedBytes / exactToolTokens : 0;
    const calibrated = rawRatio >= MIN_CHARS_PER_TOKEN && rawRatio <= MAX_CHARS_PER_TOKEN;
    const charsPerToken = calibrated ? rawRatio : FALLBACK_CHARS_PER_TOKEN;

    const rows = offered.map((t) => {
        let u = usage.get(t.name);
        if (u) matched.add(t.name);
        else {
            for (const alias of t.alt) {
                const x = usage.get(alias);
                if (x) {
                    u = x;
                    matched.add(alias);
                    break;
                }
            }
        }
        return {
            name: t.name,
            group: t.srv || "built-in",
            deferred: t.deferred,
            tokens: Math.round(t.bytes / charsPerToken),
            calls: u ? u.calls : 0,
            fails: u ? u.fails : 0,
            outTokens: u ? u.outTokens : 0,
            avgOut: u ? Math.round(u.avgOut) : 0,
            last: u ? u.last : 0,
            sessions: u ? u.sessions : 0,
        };
    });

    const elsewhere = agg.tools
        .filter((t) => !matched.has(t.name))
        .sort((a, b) => b.calls - a.calls)
        .slice(0, 60)
        .map((t) => ({ name: t.name, group: t.srv || "built-in", calls: t.calls, fails: t.fails, avgOut: Math.round(t.avgOut), last: t.last, sessions: t.sessions }));

    const groups = new Map();
    const grp = (name) => {
        let g = groups.get(name);
        if (!g) {
            g = { name, kind: name === "built-in" ? "builtin" : "mcp", source: "", status: "", enabled: true, error: "", offered: 0, loaded: 0, deferred: 0, loadedTokens: 0, deferredTokens: 0, used: 0, unusedLoaded: 0, unusedLoadedTokens: 0, calls: 0 };
            groups.set(name, g);
        }
        return g;
    };
    grp("built-in");
    for (const r of rows) {
        const g = grp(r.group);
        g.offered++;
        g.calls += r.calls;
        if (r.calls > 0) g.used++;
        if (r.deferred) {
            g.deferred++;
            g.deferredTokens += r.tokens;
        } else {
            g.loaded++;
            g.loadedTokens += r.tokens;
            if (r.calls === 0) {
                g.unusedLoaded++;
                g.unusedLoadedTokens += r.tokens;
            }
        }
    }
    for (const s of mcp) {
        const g = grp(s.name);
        g.kind = "mcp";
        g.listed = true;
        g.source = s.source;
        g.status = s.status;
        g.enabled = s.enabled;
        g.error = s.error;
        g.removable = !!s.removable;
        g.why = s.why || "";
        g.gone = !!s.gone;
        // While the tool list is stale, a server that was just switched shows its new state before its tools do.
        g.pending = stale && ((!s.enabled && g.offered > 0) || (s.enabled && s.status === "connected" && g.offered === 0));
    }
    const groupList = [...groups.values()]
        .filter((g) => g.offered > 0 || g.kind === "mcp")
        .sort((a, b) => (a.kind === "builtin" ? -1 : b.kind === "builtin" ? 1 : b.loadedTokens - a.loadedTokens || b.offered - a.offered));

    const loaded = rows.filter((r) => !r.deferred);
    const unusedLoaded = loaded.filter((r) => r.calls === 0);
    const summary = {
        offered: rows.length,
        loaded: loaded.length,
        deferred: rows.length - loaded.length,
        loadedTokens: loaded.reduce((s, r) => s + r.tokens, 0),
        deferredTokens: rows.reduce((s, r) => s + (r.deferred ? r.tokens : 0), 0),
        exactToolTokens,
        calibrated,
        charsPerToken: round1(charsPerToken),
        used: rows.filter((r) => r.calls > 0).length,
        usedLoaded: loaded.length - unusedLoaded.length,
        unusedLoaded: unusedLoaded.length,
        unusedLoadedTokens: unusedLoaded.reduce((s, r) => s + r.tokens, 0),
        usedElsewhere: agg.tools.length - matched.size,
    };
    return { rows, elsewhere, groups: groupList, summary, stale };
}

function buildSkills({ skills, agg }) {
    const used = new Map(agg.skills.map((s) => [s.name, s]));
    const seen = new Set();
    const rows = skills.map((k) => {
        const u = used.get(k.name);
        if (u) seen.add(k.name);
        return { name: k.name, source: k.source, enabled: k.enabled, tokens: k.enabled ? k.tokens : 0, cost: k.tokens, uses: u ? u.uses : 0, userInvoked: u ? u.userInvoked : 0, last: u ? u.last : 0, sessions: u ? u.sessions : 0, rid: k.rid || "", removable: !!k.removable, why: k.why || "", gone: !!k.gone, shared: !!k.shared };
    });
    const enabled = rows.filter((r) => r.enabled);
    const unused = enabled.filter((r) => r.uses === 0);
    return {
        rows,
        elsewhere: agg.skills.filter((s) => !seen.has(s.name)).map((s) => ({ name: s.name, uses: s.uses, last: s.last, source: s.source })),
        summary: {
            total: rows.length,
            enabled: enabled.length,
            used: enabled.length - unused.length,
            unused: unused.length,
            listingTokens: enabled.reduce((s, r) => s + r.tokens, 0),
            unusedTokens: unused.reduce((s, r) => s + r.tokens, 0),
        },
    };
}

function buildAgents({ agents, agg, taskTool }) {
    const runs = new Map(agg.agents.map((a) => [a.name, a]));
    const rows = agents.map((a) => {
        const r = runs.get(a.name);
        return { name: a.name, source: a.source, toolsN: a.toolsN, model: a.model, runs: r ? r.runs : 0, failed: r ? r.failed : 0, last: r ? r.last : 0, avgMs: r && r.runs ? Math.round(r.ms / r.runs) : 0, avgTokens: r && r.runs ? Math.round(r.tokens / r.runs) : 0 };
    });
    const custom = rows.filter((r) => r.source && r.source !== "builtin");
    return {
        rows,
        summary: {
            total: rows.length,
            custom: custom.length,
            customUnused: custom.filter((r) => r.runs === 0).length,
            taskTokens: taskTool ? taskTool.tokens : 0,
            taskCalls: taskTool ? taskTool.calls : 0,
            runs: agg.agents.reduce((s, a) => s + a.runs, 0),
        },
    };
}

/** What can be switched from the dashboard: the instruction files (largest first) and whether this view may switch anything. */
function buildCustomize({ canToggle, instructions }) {
    const rows = Array.isArray(instructions) ? instructions.slice().sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name)) : null;
    const on = rows ? rows.filter((r) => r.enabled) : [];
    return {
        canToggle,
        instructions: rows,
        summary: rows ? { total: rows.length, enabled: on.length, enabledTokens: on.reduce((s, r) => s + r.tokens, 0), startsOff: rows.filter((r) => r.startsOff).length } : null,
    };
}

function recommend(f) {
    const { T, totalAiu, days, budget, tools, skills, agents, mcp, agg, titleOf, avgCrRate, hostAvailable, canToggle } = f;
    const recs = [];
    const push = (r) => recs.push({ severity: "low", order: 1, evidence: [], impact: "", action: "", impactAiu: 0, ...r });
    const bySavings = (v) => (v >= 0.25 * totalAiu ? "high" : v >= 0.08 * totalAiu ? "medium" : "low");
    const win = windowLabel(days);
    const toolDefAiu = aiu(T.toolDefNano);
    // Extra advice, only where this view can actually do something about it.
    const here = (text) => (canToggle ? ` ${text}` : "");

    for (const s of mcp) {
        if (!s.enabled) continue;
        if (s.status === "failed") {
            push({
                id: `mcp-failed-${s.name}`,
                severity: "high",
                order: 0,
                title: `MCP server "${s.name}" failed to start`,
                detail: "None of its tools are available to sessions until it connects, so any workflow that relies on it silently falls back to something else (or fails).",
                evidence: s.error ? [s.error] : [],
                action: "Check the server's URL and credentials in your MCP configuration, or disable it if you no longer need it." + here("You can switch it off for this session, or remove it from your config, in the MCP servers card below."),
            });
        } else if (s.status === "needs-auth") {
            push({
                id: `mcp-auth-${s.name}`,
                severity: "medium",
                order: 0,
                title: `MCP server "${s.name}" needs you to sign in`,
                detail: "Its tools stay unavailable until you authenticate.",
                action: "Open Customize → Installed, find the server and choose Sign in.",
            });
        }
    }

    if (budget && budget.available && budget.fixed > 0 && budget.fixedPct >= 15) {
        const top = tools.groups.filter((g) => g.loadedTokens > 0).slice(0, 3).map((g) => `${g.name}: ${fmtTok(g.loadedTokens)} tokens in ${plural(g.loaded, "loaded tool")}`);
        push({
            id: "fixed-overhead",
            severity: budget.fixedPct >= 25 ? "medium" : "low",
            title: `${fmtTok(budget.fixed)} tokens (${Math.round(budget.fixedPct)}%) of the context window is fixed overhead`,
            detail: `The system prompt (≈ ${fmtTok(budget.system)}) and tool definitions (≈ ${fmtTok(budget.tools)}) are sent with every model call before your conversation even starts. Tool definitions alone were ≈ ${fmtAiu(toolDefAiu)} AIU in ${win} (${Math.round(share(toolDefAiu, totalAiu))}% of the total).`,
            evidence: top,
            impact: `${fmtTok(budget.fixed)} tokens on every call`,
            impactAiu: toolDefAiu,
            action: "For focused work, use a custom agent with an explicit tools allowlist, and keep MCP servers you rarely use switched off.",
        });
    }

    if (hostAvailable && tools.summary.unusedLoadedTokens >= 2000) {
        const s = tools.summary;
        const est = toolDefAiu * (s.unusedLoadedTokens / Math.max(1, s.loadedTokens));
        const names = tools.rows.filter((r) => !r.deferred && r.calls === 0).sort((a, b) => b.tokens - a.tokens);
        push({
            id: "unused-loaded-tools",
            severity: s.unusedLoadedTokens >= 8000 ? "medium" : "low",
            title: `${plural(s.unusedLoaded, "loaded tool")} not used in ${win} (≈ ${fmtTok(s.unusedLoadedTokens)} tokens per call)`,
            detail: "Their definitions ride along with every model call but no session called them. Most are built into the app and cannot be removed one by one; a custom agent with a tools allowlist, or turning off an MCP server you don't use, is what shrinks this.",
            evidence: [names.slice(0, 12).map((r) => `${r.name} (${fmtTok(r.tokens)})`).join(", ") + (names.length > 12 ? `, +${names.length - 12} more` : "")],
            impact: `≈ ${fmtAiu(est)} AIU (${Math.round(share(est, totalAiu))}% of the total) in ${win}`,
            impactAiu: est,
            action: "Check the Tools table below (filter: loaded + unused) and decide which groups you actually need." + here("MCP servers can be switched off or removed in the MCP servers card."),
        });
    }

    if (hostAvailable && skills.summary.unused >= 5 && skills.summary.unusedTokens >= 1000) {
        const s = skills.summary;
        const est = (s.unusedTokens * T.calls * avgCrRate) / 1e9;
        push({
            id: "unused-skills",
            severity: "low",
            title: `${s.unused} of ${s.enabled} enabled skills were never invoked in ${win}`,
            detail: `Each enabled skill's name and description is listed in the system prompt of every call. The unused ones add up to ≈ ${fmtTok(s.unusedTokens)} tokens per call.`,
            evidence: [skills.rows.filter((r) => r.enabled && r.uses === 0).sort((a, b) => b.tokens - a.tokens).slice(0, 10).map((r) => r.name).join(", ")],
            impact: `≈ ${fmtAiu(est)} AIU in ${win} (cache-read price; more when the cache is cold)`,
            impactAiu: est,
            action: canToggle
                ? "Switch off the skills you don't use in the Skills card below (this session only; they stay installed and can be switched on again any time), or select them there and choose Remove to clear them out. Removed skills go to a bin you can restore them from."
                : "Disable the skills you don't use (they stay installed and can be re-enabled any time), or remove the ones you will never use.",
        });
    }

    if (hostAvailable && agents.summary.custom > 0 && agents.summary.customUnused === agents.summary.custom) {
        const s = agents.summary;
        push({
            id: "unused-agents",
            severity: "low",
            title: `${plural(s.custom, "custom agent")} defined, none run in ${win}`,
            detail: `Custom agents are described inside the task tool's definition (≈ ${fmtTok(s.taskTokens)} tokens on every call). Either you could be using them, or they are dead weight.`,
            evidence: [agents.rows.filter((r) => r.source && r.source !== "builtin").map((r) => r.name).join(", ")],
            impact: `≈ ${fmtTok(s.taskTokens)} tokens per call`,
            action: "Use them for the tasks they were built for, or delete the agent files you no longer need (agents can't be removed from this dashboard).",
        });
    }

    if (T.cold >= 5 && T.coldExcessNano > 0) {
        const ex = aiu(T.coldExcessNano);
        const worst = agg.sessions
            .filter((s) => s.coldExcessNano > 0)
            .sort((a, b) => b.coldExcessNano - a.coldExcessNano)
            .slice(0, 4)
            .map((s) => `${shorten(titleOf.get(s.id) || s.id.slice(0, 8), 48)} — ≈ ${fmtAiu(aiu(s.coldExcessNano))} AIU`);
        push({
            id: "cold-cache",
            severity: bySavings(ex),
            title: `${plural(T.cold, "call")} re-wrote an expired prompt cache (≈ ${fmtAiu(ex)} AIU)`,
            detail: `The prompt cache lives about 5 minutes. When a session sits idle longer, the next call pays the cache-write price (25× the read price) for the whole context again. ${T.coldIdle} of these calls followed an idle gap longer than the cache lifetime. That is an upper bound of ≈ ${Math.round(share(ex, totalAiu))}% of all AIU in ${win}; the part you can actually avoid is whatever you finish, compact or hand off before stepping away.`,
            evidence: worst,
            impact: `≈ ${fmtAiu(ex)} AIU (${Math.round(share(ex, totalAiu))}%)`,
            impactAiu: ex,
            action: "The cost scales with context size: before a long break, wrap up or start a fresh session instead of resuming a very large one, and reply within 5 minutes when you can.",
        });
    }

    const comp = agg.sessions.filter((s) => s.compactions >= 2).sort((a, b) => b.compactions - a.compactions);
    if (agg.compactions >= 6 && comp.length) {
        const blocked = agg.sessions.reduce((s, x) => s + x.blockMs, 0);
        push({
            id: "compactions",
            severity: agg.compactions >= 15 ? "medium" : "low",
            title: `${plural(agg.compactions, "auto-compaction")} in ${win}, ${plural(comp.length, "session")} hit it repeatedly`,
            detail: `Auto-compaction starts at about ${COMPACT_AT_PCT}% of the window; it summarises history (details can be lost) and paused work for ≈ ${Math.round(blocked / 1000)} s in total.`,
            evidence: comp.slice(0, 4).map((s) => `${shorten(titleOf.get(s.id) || s.id.slice(0, 8), 48)} — ${s.compactions}×`),
            action: "Split long tasks into focused sessions, or hand exploration to sub-agents so the main context stays small.",
        });
    }

    const task = tools.rows.find((r) => r.name === "task");
    const taskCalls = task ? task.calls : (agg.tools.find((t) => t.name === "task") || {}).calls || 0;
    if (taskCalls === 0 && T.calls >= 200 && agg.sessions.some((s) => s.limit && s.peakTokens / s.limit >= 0.8)) {
        const inline = ["bash", "view", "grep", "glob"].reduce((s, n) => s + ((agg.tools.find((t) => t.name === n) || {}).calls || 0), 0);
        push({
            id: "no-subagents",
            severity: "info",
            title: "You never delegate to sub-agents",
            detail: `The task tool runs an agent in its own context window and returns only a summary. In ${win} ${inline.toLocaleString("en-US")} bash/view/grep/glob calls ran inline, growing the main context until it compacted.`,
            action: "Ask for research, test runs or code exploration to be delegated, e.g. “use a sub-agent to find where X is handled”.",
        });
    }

    const outTotal = agg.tools.reduce((s, t) => s + t.outTokens, 0);
    if (outTotal >= 50_000) {
        const top = agg.tools.slice().sort((a, b) => b.outTokens - a.outTokens).slice(0, 4);
        if (share(top[0].outTokens, outTotal) >= 30) {
            push({
                id: "output-hog",
                severity: "low",
                title: `${top[0].name} produced ${Math.round(share(top[0].outTokens, outTotal))}% of all tool-output tokens`,
                detail: `Tool results are appended to the context and re-sent on every later call, so they dominate context growth. ${fmtTok(outTotal)} tokens came back from tools in ${win}.`,
                evidence: top.map((t) => `${t.name}: ${fmtTok(t.outTokens)} tokens over ${plural(t.calls, "call")} (avg ${fmtTok(t.avgOut)})`),
                action: "Ask for narrower reads (line ranges, grep before view, | head / --quiet for commands) so less raw output lands in the context.",
            });
        }
    }

    const bigSum = agg.biggest.slice(0, 5).reduce((s, b) => s + b.tokens, 0);
    if (agg.biggest.length >= 3 && bigSum >= 25_000) {
        push({
            id: "big-outputs",
            severity: "low",
            title: `A few single results added ≈ ${fmtTok(bigSum)} tokens at once`,
            detail: "One oversized tool result stays in the context for the rest of the session.",
            evidence: agg.biggest.slice(0, 5).map((b) => `${b.tool}: ${fmtTok(b.tokens)} tokens (${shorten(titleOf.get(b.session) || b.session.slice(0, 8), 40)})`),
            action: "Prefer line-range reads and targeted searches over whole-file reads.",
        });
    }

    const slow = agg.perms.reduce((s, p) => ({ n: s.n + p.slow, ms: s.ms + p.slowMs, total: s.total + p.n }), { n: 0, ms: 0, total: 0 });
    if (slow.n >= 20) {
        const top = agg.perms.filter((p) => p.slow > 0).sort((a, b) => b.slowMs - a.slowMs).slice(0, 3);
        push({
            id: "slow-approvals",
            severity: slow.ms >= 30 * 60_000 ? "medium" : "low",
            title: `${plural(slow.n, "approval")} waited 2 s or more on you (≈ ${Math.round(slow.ms / 60_000)} min in total)`,
            detail: `${slow.total.toLocaleString("en-US")} permission requests were raised in ${win}; most were granted instantly, but these stalled an agent until you responded.`,
            evidence: top.map((p) => `${p.kind}: ${p.slow} slow, ≈ ${Math.round(p.slowMs / 60_000)} min`),
            action: "If you approve the same kind of action every time, allow it so agents can keep going while you do something else.",
        });
    }

    const failing = agg.tools.filter((t) => t.calls >= 10 && t.fails / t.calls >= 0.2).sort((a, b) => b.fails - a.fails).slice(0, 4);
    if (failing.length) {
        push({
            id: "tool-failures",
            severity: "low",
            title: `${plural(failing.length, "tool")} ${failing.length === 1 ? "fails" : "fail"} more than 20% of the time`,
            detail: "Failed calls cost tokens twice: the failed attempt and the retry.",
            evidence: failing.map((t) => `${t.name}: ${t.fails}/${t.calls} failed`),
            action: "Check whether these are permission/denial results (expected) or genuine errors worth fixing at the source.",
        });
    }

    const hi = ["max", "xhigh", "high"].map((k) => [k, agg.byEffort[k]]).filter(([, v]) => v && v.calls > 0);
    const hiNano = hi.reduce((s, [, v]) => s + v.nano, 0);
    if (hi.length && share(aiu(hiNano), totalAiu) >= 5) {
        const base = agg.byEffort.medium || agg.byEffort.low;
        const hiCalls = hi.reduce((s, [, v]) => s + v.calls, 0);
        push({
            id: "high-effort",
            severity: "info",
            title: `${Math.round(share(aiu(hiNano), totalAiu))}% of AIU went to high-effort reasoning`,
            detail: `${plural(hiCalls, "call")} ran at ${hi.map(([k]) => k).join("/")} effort${base && base.calls ? `, averaging ${fmtAiu(aiu(hiNano) / hiCalls)} AIU per call versus ${fmtAiu(aiu(base.nano) / base.calls)} at ${agg.byEffort.medium ? "medium" : "low"}` : ""}.`,
            action: "Reserve high effort for genuinely hard problems; it is easy to leave on by accident.",
        });
    }

    return recs.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || a.order - b.order || b.impactAiu - a.impactAiu);
}

/**
 * The full report behind the "Context & tools" tab.
 * `deps.live` supplies the host session's offered tools/skills/agents/MCP state.
 */
export async function getContext({ days = 30, session = "" }, deps) {
    const { live, hostSessionId } = deps;
    const sinceMs = windowStartMs(days);
    await openDb();
    await ev.listEventFiles(1500);
    await Promise.race([ev.refreshAll(sinceMs), new Promise((resolve) => setTimeout(resolve, INDEX_WAIT_MS))]);
    const cov = ev.coverage(sinceMs);

    const [offered, mcp, skills, agents, instructions, src, bin] = await Promise.all([live.tools(), live.mcp(), live.skills(), live.agents(), live.instructionState(), live.source(), live.binSummary()]);
    const agentsView = await getAgents({ hostSessionId });
    const agg = ev.aggregate({ sinceMs, sessionId: session });
    const titleOf = new Map(agentsView.sessions.map((s) => [s.id, s.title]));
    // The offered toolset belongs to one session: the host, or the one a saved snapshot was taken in.
    const anchorId = hostSessionId || (src.mode === "snapshot" ? src.sessionId : "");
    const missing = new Set([...agg.sessions.map((s) => s.id), ...agg.biggest.map((b) => b.session), session, anchorId].filter((id) => id && !titleOf.has(id)));
    for (const [id, t] of await resolveTitles(missing)) titleOf.set(id, t);

    const T = agg.total;
    const totalAiu = aiu(T.nano);
    const budget = buildBudget(session || anchorId, titleOf);
    const hostAvailable = Array.isArray(offered) && offered.length > 0;

    // Anchor the per-tool estimate on the exact tool-definition size of the session the offered list came from.
    const hostRow = anchorId ? all("host-tools", "SELECT context_tool_definitions_tokens AS t FROM sessions WHERE id = ?", [anchorId])[0] : null;
    const hostState = anchorId ? ev.getState(anchorId) : null;
    const hostTotals = hostState ? ev.sessionTotals(hostState) : null;
    const exactToolTokens =
        (hostRow && hostRow.t) ||
        (hostTotals && hostTotals.calls ? Math.round(hostTotals.toolDefTok / hostTotals.calls) : 0) ||
        (T.calls ? Math.round(T.toolDefTok / T.calls) : 0);
    const tools = buildTools({ offered: offered || [], mcp: mcp || [], agg, exactToolTokens, stale: live.toolsStale() });
    const skillsView = buildSkills({ skills: skills || [], agg });
    const agentsRep = buildAgents({ agents: agents || [], agg, taskTool: tools.rows.find((r) => r.name === "task") });

    const avgCrRate = T.cacheRead ? T.nanoCr / T.cacheRead : 0;
    const uncached = Math.max(0, T.input - T.cacheRead - T.cacheWrite);
    const rate = (nano, tokens) => (tokens > 0 ? round1(((nano / tokens) * 1e6) / 1e9) : 0);
    const kinds = [
        { key: "cache_write", label: "Cache writes", nano: T.nanoCw, tokens: T.cacheWrite },
        { key: "cache_read", label: "Cache reads", nano: T.nanoCr, tokens: T.cacheRead },
        { key: "output", label: "Output", nano: T.nanoOut, tokens: T.output },
        { key: "input", label: "Uncached input", nano: T.nanoIn, tokens: uncached },
    ];
    const perCall = (m) => Object.entries(m).map(([k, v]) => ({ key: k, calls: v.calls, aiu: aiu(v.nano), perCall: v.calls ? aiu(v.nano) / v.calls : 0 })).sort((a, b) => b.aiu - a.aiu);

    const perms = agg.perms.map((p) => ({ kind: p.kind, total: p.n, slow: p.slow, slowMs: p.slowMs, denied: p.denied }));
    const outTotal = agg.tools.reduce((s, t) => s + t.outTokens, 0);
    const hogs = agg.tools
        .filter((t) => t.outTokens > 0)
        .sort((a, b) => b.outTokens - a.outTokens)
        .slice(0, 12)
        .map((t) => ({ name: t.name, outTokens: t.outTokens, share: round1(share(t.outTokens, outTotal)), calls: t.calls, avgOut: Math.round(t.avgOut), maxOut: t.maxOut }));

    const sessions = agg.sessions
        .slice()
        .sort((a, b) => b.nano - a.nano)
        .slice(0, 30)
        .map((s) => ({
            id: s.id,
            title: titleOf.get(s.id) || s.id.slice(0, 8),
            last: s.last,
            model: s.model,
            effort: s.effort,
            aiu: aiu(s.nano),
            calls: s.calls,
            userMsgs: s.userMsgs,
            peakPct: s.limit ? round1(share(s.peakTokens, s.limit)) : 0,
            compactions: s.compactions,
            blockMs: s.blockMs,
            cold: s.cold,
            coldAiu: aiu(s.coldExcessNano),
            cacheHitPct: round1(s.cacheHit * 100),
            errors: s.errors,
            slowApprovals: s.slowApprovals,
        }));

    const customize = buildCustomize({ canToggle: live.canToggle(), instructions });
    const recs = recommend({ T, totalAiu, days, budget, tools, skills: skillsView, agents: agentsRep, mcp: mcp || [], agg, titleOf, avgCrRate, hostAvailable, canToggle: customize.canToggle });

    const states = ev.allStates();
    return {
        at: Date.now(),
        windowDays: days,
        sinceMs,
        scope: session ? { kind: "session", id: session, title: titleOf.get(session) || session.slice(0, 8) } : { kind: "all" },
        index: { indexed: cov.indexed, total: cov.total, partial: cov.indexed < cov.total, progress: ev.indexProgress() },
        host: { sessionId: anchorId, title: titleOf.get(anchorId) || "", toolsAvailable: hostAvailable, source: src.mode, standalone: src.standalone, at: src.at },
        budget,
        cost: {
            totalAiu,
            calls: T.calls,
            userCalls: T.userCalls,
            agentCalls: T.calls - T.userCalls,
            userMsgs: agg.userMsgs,
            aiuPerUserMsg: agg.userMsgs ? totalAiu / agg.userMsgs : 0,
            kinds: kinds.map((k) => ({ key: k.key, label: k.label, aiu: aiu(k.nano), share: round1(share(k.nano, T.nano)), tokens: k.tokens, ratePerM: rate(k.nano, k.tokens) })),
            tokens: { input: T.input, cacheRead: T.cacheRead, cacheWrite: T.cacheWrite, output: T.output, reasoning: T.reasoning },
            cacheHitPct: round1(share(T.cacheRead, T.input)),
            cold: { calls: T.cold, idleCalls: T.coldIdle, excessAiu: aiu(T.coldExcessNano), sharePct: round1(share(T.coldExcessNano, T.nano)) },
            toolDef: { aiu: aiu(T.toolDefNano), sharePct: round1(share(T.toolDefNano, T.nano)), avgTokens: T.calls ? Math.round(T.toolDefTok / T.calls) : 0 },
            daily: fillDays(agg.daily, sinceMs),
            byModel: perCall(agg.byModel),
            byEffort: perCall(agg.byEffort),
        },
        tools,
        skills: skillsView,
        agents: agentsRep,
        mcp: mcp || [],
        customize,
        // Whether this view may remove things, and how much already waits in the bin (the list itself has its own route).
        cleanup: { canRemove: live.canRemove(), bin },
        hogs: { byOutput: hogs, outTotal, biggest: agg.biggest.map((b) => ({ tool: b.tool, tokens: b.tokens, ts: b.ts, session: b.session, title: titleOf.get(b.session) || b.session.slice(0, 8) })) },
        approvals: { kinds: perms, slow: perms.reduce((s, p) => s + p.slow, 0), slowMs: perms.reduce((s, p) => s + p.slowMs, 0), total: perms.reduce((s, p) => s + p.total, 0) },
        sessions,
        recs,
        diagnostics: {
            db: dbStatus(),
            rpcErrors: live.errors(),
            indexedFiles: states.length,
            unknownLines: states.reduce((s, x) => s + x.unknown, 0),
            badJsonLines: states.reduce((s, x) => s + x.badJson, 0),
            errors: agg.errors,
        },
    };
}

/** A compact, prompt-free digest of the report for the canvas actions the agent can call. */
export function digest(r) {
    const unusedLoaded = r.tools.rows.filter((t) => !t.deferred && t.calls === 0).sort((a, b) => b.tokens - a.tokens);
    return {
        window: windowLabel(r.windowDays),
        scope: r.scope,
        partialIndex: r.index.partial,
        cost: {
            totalAiu: Math.round(r.cost.totalAiu),
            calls: r.cost.calls,
            userMessages: r.cost.userMsgs,
            cacheHitPct: r.cost.cacheHitPct,
            share: Object.fromEntries(r.cost.kinds.map((k) => [k.key, `${k.share}%`])),
            coldCacheAiu: Math.round(r.cost.cold.excessAiu),
            toolDefinitionAiu: Math.round(r.cost.toolDef.aiu),
        },
        contextBudget: r.budget && r.budget.available ? { session: r.budget.title, usedPct: r.budget.pct, fixedOverheadTokens: r.budget.fixed, limit: r.budget.limit } : null,
        tools: {
            ...r.tools.summary,
            unusedLoadedTop: unusedLoaded.slice(0, 15).map((t) => `${t.name} (${fmtTok(t.tokens)})`),
            groups: r.tools.groups.map((g) => ({ name: g.name, status: g.status || undefined, offered: g.offered, loaded: g.loaded, loadedTokens: g.loadedTokens, used: g.used })),
        },
        skills: r.skills.summary,
        agents: r.agents.summary,
        recommendations: r.recs.slice(0, 10).map((x) => ({ severity: x.severity, title: x.title, impact: x.impact || undefined, action: x.action || undefined })),
    };
}
