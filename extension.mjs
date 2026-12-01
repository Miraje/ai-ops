// Extension: ai-ops
// One place to see every Copilot agent/session on this machine (live status) and to analyse
// context usage: which tools, skills and agents are offered versus actually used, what that
// costs in AIU, and what to change to use AI more efficiently.
//
// It reads ~/.copilot data and this session's RPC state. It changes things only when you ask for it in
// the dashboard: switching skills, MCP servers and instruction files on or off for this session, and, when
// you clean up, moving them to a bin where you can restore them or delete them for good. The actions below
// that the agent can call are read-only. The UI is a loopback page served by lib/server.mjs.

import { joinSession, createCanvas, CanvasError } from "@github/copilot-sdk/extension";
import { createDashboard } from "./lib/server.mjs";
import { dbg, shorten } from "./lib/util.mjs";

process.on("uncaughtException", (e) => dbg("uncaughtException", e));
process.on("unhandledRejection", (e) => dbg("unhandledRejection", e));

// `session` is assigned after joinSession resolves; open() may run before that when a panel is rehydrated.
let session = null;
const dashboard = createDashboard(() => session);

const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

function guarded(fn) {
    return async (ctx) => {
        try {
            return await fn(ctx.input || {});
        } catch (e) {
            dbg("action failed", ctx.actionName, e);
            throw new CanvasError("ai_ops_failed", shorten(String((e && e.message) || e), 200));
        }
    };
}

const canvas = createCanvas({
    id: "ai-ops",
    displayName: "AI ops",
    description: "Live status of every Copilot agent and session on this machine, plus context and tool-usage analysis with efficiency recommendations.",
    inputSchema: {
        type: "object",
        properties: {
            tab: { type: "string", enum: ["agents", "context"], description: "Tab to show first. Defaults to the last one used." },
        },
        additionalProperties: false,
    },
    actions: [
        {
            name: "get_status",
            description: "Compact snapshot of all running/live agents: counts, which need attention (waiting for approval, errors), context fill, runtimes and failed MCP servers.",
            inputSchema: {
                type: "object",
                properties: {
                    limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum sessions to return (default 15)." },
                    includeIdle: { type: "boolean", description: "Include idle live sessions (default true)." },
                },
                additionalProperties: false,
            },
            handler: guarded((input) => dashboard.status(input)),
        },
        {
            name: "get_context_report",
            description: "Digest of the context and tool-usage analysis: AIU cost breakdown, tools/skills/agents offered versus used, context budget and ranked recommendations.",
            inputSchema: {
                type: "object",
                properties: {
                    days: { type: "integer", enum: [0, 1, 7, 30, 90], description: "Analysis window in days; 0 means all recorded history (default 30)." },
                    sessionId: { type: "string", pattern: UUID_PATTERN, description: "Limit the analysis to one session." },
                },
                additionalProperties: false,
            },
            handler: guarded((input) => dashboard.contextDigest({ days: input.days, session: input.sessionId })),
        },
        {
            name: "refresh",
            description: "Drop cached tool, MCP and report data so the next request re-reads everything (e.g. after changing MCP servers or skills).",
            handler: guarded(async () => {
                dashboard.refresh();
                return { ok: true };
            }),
        },
    ],
    open: async (ctx) => {
        const base = await dashboard.attach(ctx.instanceId);
        const tab = ctx.input && ctx.input.tab;
        return { url: tab ? `${base}#${tab}` : base, title: "AI ops" };
    },
    onClose: async (ctx) => {
        await dashboard.detach(ctx.instanceId);
    },
});

session = await joinSession({ canvases: [canvas] });

// The app may not remember instruction switches made here across a restart; put them back (best effort).
dashboard.restore().catch((e) => dbg("restore failed", e));
