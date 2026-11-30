// Runs the AI ops dashboard outside the Copilot app: a background web server on a fixed local port with a stable
// URL (for any browser), and a terminal summary (for an IDE terminal). Same server and UI as the canvas.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ARTIFACTS_DIR, dbg } from "./lib/util.mjs";
import { pidAlive, psInfo } from "./lib/procs.mjs";

const SELF = fileURLToPath(import.meta.url);
const CMD = process.env.AI_OPS_CMD || "ai-ops";
const CONFIG_FILE = join(ARTIFACTS_DIR, "standalone.json");
const LOG_FILE = join(ARTIFACTS_DIR, "standalone.log");
// Below the OS's ephemeral port range, so nothing else is handed it at random.
const DEFAULT_PORT = 47813;
const LOG_LIMIT = 512 * 1024;
const START_TIMEOUT_MS = 8000;
const STOP_TIMEOUT_MS = 4000;
const WATCH_MS = 3000;
const LIST_LIMIT = 15;

const USAGE = `AI ops: your Copilot agents and context usage, outside the Copilot app

Usage: ${CMD} [command] [options]

Commands:
  open      Start the dashboard if needed and open it in your browser (default)
  start     Start the dashboard in the background without opening a browser
  stop      Stop the background dashboard
  restart   Stop and start again (needed after the extension code is updated)
  status    Print a summary of your agents in this terminal
  url       Print the dashboard URL
  run       Run the dashboard in the foreground (Ctrl+C to stop)
  rotate    Create a new secret for the URL; old links stop working

Options:
  --port N     Port to serve on (default ${DEFAULT_PORT}; remembered)
  --no-open    With "open": only start the dashboard
  --json       With "status": print JSON
  -w, --watch  With "status": refresh every ${WATCH_MS / 1000} seconds`;

class CliError extends Error {}
const fail = (message) => {
    throw new CliError(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- saved settings: the port and the secret in the URL ---------- */

function loadConfig() {
    try {
        const c = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
        if (Number.isInteger(c.port) && c.port > 0 && c.port < 65536 && /^[0-9a-f]{32}$/.test(c.token)) return { port: c.port, token: c.token };
    } catch {
        /* missing or unreadable: create a new one */
    }
    return null;
}

function saveConfig(cfg) {
    mkdirSync(ARTIFACTS_DIR, { recursive: true });
    const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, CONFIG_FILE);
}

function getConfig() {
    let cfg = loadConfig();
    if (!cfg) {
        cfg = { port: DEFAULT_PORT, token: randomBytes(16).toString("hex") };
        saveConfig(cfg);
    }
    return cfg;
}

function withPort(cfg, port) {
    if (!port || port === cfg.port) return cfg;
    const next = { ...cfg, port };
    saveConfig(next);
    return next;
}

const urlOf = (cfg) => `http://127.0.0.1:${cfg.port}/${cfg.token}/`;

/* ---------- finding and controlling the background server ---------- */

/** The server's health report when this config's dashboard is answering, else null. */
async function probe(cfg, timeoutMs = 1500) {
    try {
        const res = await fetch(`${urlOf(cfg)}api/health`, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) return null;
        const body = await res.json();
        return body && body.ok && body.mode === "standalone" ? body : null;
    } catch {
        return null;
    }
}

function logTail(lines, from = 0) {
    try {
        return readFileSync(LOG_FILE).subarray(from).toString("utf8").trimEnd().split("\n").slice(-lines).join("\n");
    } catch {
        return "";
    }
}

async function startServer(cfg) {
    mkdirSync(ARTIFACTS_DIR, { recursive: true });
    try {
        if (statSync(LOG_FILE).size > LOG_LIMIT) truncateSync(LOG_FILE, 0);
    } catch {
        /* no log yet */
    }
    // Only what this attempt writes is worth showing if it fails.
    let logFrom = 0;
    try {
        logFrom = statSync(LOG_FILE).size;
    } catch {
        /* no log yet */
    }
    const out = openSync(LOG_FILE, "a", 0o600);
    let exited = null;
    // detached: the server outlives this command and the terminal it was started from.
    const child = spawn(process.execPath, [SELF, "run"], { detached: true, stdio: ["ignore", out, out], env: { ...process.env, NODE_NO_WARNINGS: "1" } });
    child.once("exit", (code, signal) => {
        exited = { code, signal };
    });
    child.once("error", (e) => {
        exited = { error: e };
    });
    closeSync(out);
    child.unref();

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const health = await probe(cfg, 800);
        if (health) return health;
        if (exited) break;
        await sleep(150);
    }
    if (!exited) {
        try {
            process.kill(child.pid, "SIGTERM");
        } catch {
            /* already gone */
        }
    }
    const tail = logTail(12, logFrom);
    const hint = /EADDRINUSE/.test(tail) ? `\nPort ${cfg.port} is in use by something else. Pick another with: ${CMD} start --port ${cfg.port + 1}` : "";
    return fail(`The dashboard did not start.${hint}${tail ? `\n\n${LOG_FILE}:\n${tail}` : ""}`);
}

/** Stops the background server. Returns its pid, or null when none was running. */
async function stopServer() {
    const cfg = loadConfig();
    const health = cfg ? await probe(cfg) : null;
    if (!health) return null;
    const pid = health.pid;
    const info = Number.isInteger(pid) && pid > 1 ? (await psInfo([pid])).get(pid) : null;
    if (!info || !/standalone\.mjs/.test(info.command)) fail(`The dashboard on port ${cfg.port} reports pid ${pid}, which is not an ai-ops process. Not stopping it.`);
    process.kill(pid, "SIGTERM");
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (!pidAlive(pid)) return pid;
        await sleep(100);
    }
    return fail(`pid ${pid} did not exit within ${STOP_TIMEOUT_MS / 1000} seconds. Try: kill -9 ${pid}`);
}

async function ensureRunning(opts) {
    let cfg = getConfig();
    const health = await probe(cfg);
    if (health) {
        if (opts.port && opts.port !== cfg.port) fail(`Already running on port ${cfg.port}. Run "${CMD} stop" first to use port ${opts.port}.`);
        return { cfg, health, already: true };
    }
    cfg = withPort(cfg, opts.port);
    return { cfg, health: await startServer(cfg), already: false };
}

function openBrowser(url) {
    const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => console.error(`Could not launch a browser. Open this address yourself:\n${url}`));
    child.unref();
}

/* ---------- commands ---------- */

async function cmdStart(opts) {
    const { cfg, health, already } = await ensureRunning(opts);
    console.log(`${already ? "Already running" : "Started"} (pid ${health.pid}): ${urlOf(cfg)}`);
    return cfg;
}

async function cmdOpen(opts) {
    const cfg = await cmdStart(opts);
    if (!opts.noOpen) openBrowser(urlOf(cfg));
}

async function cmdStop() {
    const pid = await stopServer();
    console.log(pid ? `Stopped (pid ${pid}).` : "Not running.");
}

async function cmdRestart(opts) {
    await stopServer();
    await cmdStart(opts);
}

async function cmdUrl() {
    const cfg = getConfig();
    console.log(urlOf(cfg));
    if (!(await probe(cfg))) console.error(`(not running: start it with "${CMD} start")`);
}

async function cmdRotate(opts) {
    const wasRunning = await stopServer();
    saveConfig({ ...getConfig(), token: randomBytes(16).toString("hex") });
    console.log("New secret created. Links with the old one no longer work.");
    if (wasRunning) await cmdStart(opts);
    else console.log(`New address: ${urlOf(getConfig())}`);
}

/** Foreground server. This is also what the background process runs. */
async function cmdRun(opts) {
    const cfg = withPort(getConfig(), opts.port);
    const running = await probe(cfg);
    if (running) fail(`Already running (pid ${running.pid}). Use "${CMD} stop" first.`);
    process.on("unhandledRejection", (e) => dbg("unhandled rejection", e));
    process.on("uncaughtException", (e) => {
        dbg("uncaught exception", e);
        process.exit(1);
    });
    const { createDashboard } = await import("./lib/server.mjs");
    const dashboard = createDashboard(() => null, { standalone: true, port: cfg.port, token: cfg.token });
    let url;
    try {
        url = await dashboard.attach("standalone");
    } catch (e) {
        if (e && e.code === "EADDRINUSE") fail(`EADDRINUSE: port ${cfg.port} is already in use.`);
        throw e;
    }
    // The background process logs to a file: keep the secret out of it.
    console.log(process.stdout.isTTY ? `AI ops dashboard (pid ${process.pid}) at ${url}` : `AI ops dashboard (pid ${process.pid}) listening on port ${cfg.port}`);
    const quit = () => {
        // Closing can stall on open connections; the exit must not.
        setTimeout(() => process.exit(0), 1500).unref();
        dashboard.shutdown().finally(() => process.exit(0));
    };
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
}

/* ---------- terminal summary ---------- */

const COLOR = !!process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint("1");
const dim = paint("2");
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const magenta = paint("35");
const STATE_PAINT = { waiting: yellow, error: red, running: green, stale: magenta, idle: dim };
const CLIENT = { app: "Copilot app", intellij: "IntelliJ", vscode: "VS Code", internal: "Internal", other: "Other" };

// Titles and errors come from sessions and servers: never let them put control sequences on the terminal.
const clean = (text) => String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
const fit = (text, n) => (text.length > n ? `${text.slice(0, Math.max(0, n - 1))}…` : text);
const pad = (text, n) => fit(text, n).padEnd(n);

function ago(ms) {
    const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (sec < 60) return "just now";
    if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
    if (sec < 172800) return `${Math.floor(sec / 3600)} h ago`;
    return `${Math.floor(sec / 86400)} d ago`;
}

function upFor(sec) {
    if (sec < 60) return `${sec}s`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
    return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
}

function formatStatus(s, web, cfg) {
    const width = Math.max(60, Math.min(process.stdout.columns || 100, 150));
    const c = s.counts;
    const n = (count, label, tone) => (count ? tone(`${count} ${label}`) : dim(`0 ${label}`));
    const lines = [`${bold("AI ops")}  ${n(c.running, "running", green)} · ${n(c.attention, c.attention === 1 ? "needs attention" : "need attention", yellow)} · ${c.live} live · ${c.runtimes} ${c.runtimes === 1 ? "runtime" : "runtimes"}`, ""];

    const widths = { state: 8, client: 11, ctx: 4 };
    const titleWidth = width - (widths.state + widths.client + widths.ctx + 3);
    if (s.sessions.length) {
        lines.push(dim(`${pad("STATE", widths.state)} ${pad("CLIENT", widths.client)} ${pad("CTX", widths.ctx)} SESSION`));
        for (const row of s.sessions) {
            const tone = STATE_PAINT[row.state] || ((t) => t);
            const ctx = typeof row.contextPct === "number" ? `${row.contextPct}%` : "–";
            lines.push(`${tone(pad(row.state, widths.state))} ${pad(CLIENT[row.client] || clean(row.client), widths.client)} ${pad(ctx, widths.ctx)} ${fit(clean(row.title) || "Untitled", titleWidth)}`);
            const detail = row.state === "running" ? (row.currentTool ? `running ${clean(row.currentTool)}` : "") : row.state === "idle" ? "" : clean(row.detail);
            if (detail) lines.push(dim(`${" ".repeat(widths.state + widths.client + widths.ctx + 3)}${fit(detail, titleWidth)}`));
        }
        if (s.sessions.length >= LIST_LIMIT) lines.push(dim(`Showing the ${LIST_LIMIT} most relevant. The dashboard lists them all.`));
    } else {
        lines.push(dim("No live sessions."));
    }

    if (s.mcpProblems.length) {
        const age = s.inventory && s.inventory.source === "snapshot" ? ` (saved ${ago(Date.parse(s.inventory.at))})` : "";
        lines.push("", red(`MCP problems${age}:`));
        for (const m of s.mcpProblems) lines.push(`  ${bold(clean(m.name))} ${clean(m.status)}${m.error ? dim(`  ${fit(clean(m.error), width - 20)}`) : ""}`);
    }

    lines.push("");
    lines.push(web ? `${dim("Dashboard")}  ${urlOf(cfg)}  ${dim(`(pid ${web.pid}, up ${upFor(web.uptimeSec)})`)}` : `${dim("Dashboard")}  not running. Start it with: ${CMD} open`);
    return lines;
}

async function cmdStatus(opts) {
    const { createDashboard } = await import("./lib/server.mjs");
    const dashboard = createDashboard(() => null, { standalone: true });
    const cfg = loadConfig();
    const snapshot = async () => {
        const [s, web] = await Promise.all([dashboard.status({ limit: LIST_LIMIT }), cfg ? probe(cfg, 800) : null]);
        return { s, web };
    };

    if (opts.json) {
        const { s, web } = await snapshot();
        console.log(JSON.stringify({ ...s, dashboard: web ? { running: true, url: urlOf(cfg), pid: web.pid, uptimeSec: web.uptimeSec } : { running: false } }, null, 2));
        return;
    }
    if (!(opts.watch && process.stdout.isTTY)) {
        const { s, web } = await snapshot();
        console.log(formatStatus(s, web, cfg).join("\n"));
        return;
    }
    for (;;) {
        let lines;
        try {
            const { s, web } = await snapshot();
            lines = formatStatus(s, web, cfg);
        } catch (e) {
            lines = [red(`Could not read the status: ${clean(e && e.message)}`)];
        }
        lines.push("", dim(`Updated ${new Date().toLocaleTimeString()} · refreshes every ${WATCH_MS / 1000} s · Ctrl+C to quit`));
        // Overwrite in place and clear what is left over, so the screen does not flash.
        process.stdout.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join("\n")}\n\x1b[J`);
        await sleep(WATCH_MS);
    }
}

/* ---------- entry point ---------- */

const COMMANDS = { open: cmdOpen, start: cmdStart, stop: cmdStop, restart: cmdRestart, status: cmdStatus, url: cmdUrl, run: cmdRun, rotate: cmdRotate };

function parsePort(value) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) fail(`Invalid port: ${value ?? "(missing)"}. Use a number from 1024 to 65535.`);
    return port;
}

function parseArgs(argv) {
    const opts = { cmd: "", port: 0, noOpen: false, json: false, watch: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const eq = /^--port=(.*)$/.exec(arg);
        if (arg === "-h" || arg === "--help") opts.help = true;
        else if (arg === "--no-open") opts.noOpen = true;
        else if (arg === "--json") opts.json = true;
        else if (arg === "-w" || arg === "--watch") opts.watch = true;
        else if (arg === "--port" || arg === "-p") opts.port = parsePort(argv[++i]);
        else if (eq) opts.port = parsePort(eq[1]);
        else if (arg.startsWith("-")) fail(`Unknown option: ${arg}`);
        else if (!opts.cmd) opts.cmd = arg;
        else fail(`Unexpected argument: ${arg}`);
    }
    return opts;
}

async function main() {
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major < 22 || (major === 22 && minor < 13) || (major === 23 && minor < 4)) {
        fail(`AI ops needs Node.js 22.13 or newer (this is ${process.version}). It uses the built-in node:sqlite.`);
    }
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(USAGE);
        return { code: 0, keepAlive: false };
    }
    const name = opts.cmd || "open";
    const run = COMMANDS[name];
    if (!run) fail(`Unknown command: ${name}\n\n${USAGE}`);
    await run(opts);
    return { code: 0, keepAlive: name === "run" };
}

process.stdout.on("error", () => {});
let result;
try {
    result = await main();
} catch (e) {
    console.error(e instanceof CliError ? e.message : (e && e.stack) || String(e));
    result = { code: e instanceof CliError && /EADDRINUSE/.test(e.message) ? 3 : 1, keepAlive: false };
}
if (!result.keepAlive) {
    // Open sockets and child handles must not hold the command open once the output is written.
    await new Promise((resolve) => process.stdout.write("", resolve));
    process.exit(result.code);
}
