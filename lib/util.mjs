import { homedir } from "node:os";
import { join } from "node:path";

export const COPILOT_HOME = process.env.COPILOT_HOME || join(homedir(), ".copilot");
export const SESSION_STATE = join(COPILOT_HOME, "session-state");
export const DB_PATH = join(COPILOT_HOME, "data.db");
export const EXT_DIR = join(COPILOT_HOME, "extensions", "ai-ops");
export const ARTIFACTS_DIR = join(EXT_DIR, "artifacts");

export const tick = () => new Promise((resolve) => setImmediate(resolve));

export function dbg(...args) {
    // stdout is reserved for JSON-RPC; stderr lands in the extension log file.
    try {
        const text = args
            .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === "string" ? a : JSON.stringify(a)))
            .join(" ");
        process.stderr.write(`[ai-ops] ${text}\n`);
    } catch {
        /* ignore */
    }
}

const pad = (n) => (n < 10 ? "0" + n : "" + n);

export function localDay(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local-midnight start of a window of `days` days ending today (1 = today only). 0 or less means "all time". */
export function windowStartMs(days) {
    if (!(days > 0)) return 0;
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - (days - 1));
    return d.getTime();
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s) => typeof s === "string" && UUID_RE.test(s);

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

export function shorten(s, n) {
    if (typeof s !== "string") return "";
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

export function parseMs(iso) {
    if (typeof iso !== "string") return 0;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : 0;
}

export async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (true) {
            const i = next++;
            if (i >= items.length) return;
            out[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return out;
}

export function fmtTok(n) {
    if (!Number.isFinite(n)) return "–";
    const a = Math.abs(n);
    if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + "M";
    if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + "k";
    return String(Math.round(n));
}
