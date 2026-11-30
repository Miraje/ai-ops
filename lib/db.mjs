import { existsSync } from "node:fs";
import { DB_PATH, dbg } from "./util.mjs";

// Strictly read-only access to the app database. Every query is wrapped so a
// schema change in a future app version degrades a panel instead of breaking
// the whole dashboard.

let db = null;
let Ctor = null;
let openError = null;
const queryErrors = new Map();

export async function openDb() {
    if (db) return db;
    try {
        if (!Ctor) Ctor = (await import("node:sqlite")).DatabaseSync;
        if (!existsSync(DB_PATH)) throw new Error("data.db not found");
        db = new Ctor(DB_PATH, { readOnly: true });
        db.exec("PRAGMA busy_timeout = 3000");
        openError = null;
    } catch (e) {
        db = null;
        openError = String((e && e.message) || e);
        dbg("db open failed:", openError);
    }
    return db;
}

export function all(label, sql, params = []) {
    if (!db) return [];
    try {
        const rows = db.prepare(sql).all(...params);
        queryErrors.delete(label);
        return rows;
    } catch (e) {
        const msg = String((e && e.message) || e);
        if (queryErrors.get(label) !== msg) dbg(`query "${label}" failed:`, msg);
        queryErrors.set(label, msg);
        // A replaced or locked file can leave a dead handle behind; reopen on the next call.
        if (/disk I\/O|not a database|database is locked|closed/i.test(msg)) closeDb();
        return [];
    }
}

export function dbStatus() {
    return { ok: !!db, error: openError, queryErrors: Object.fromEntries(queryErrors) };
}

export function closeDb() {
    try {
        if (db) db.close();
    } catch {
        /* ignore */
    }
    db = null;
}
