// The bin: skills, MCP servers and instruction files are moved here instead of being deleted, so they can be put back.
// Changes are planned first (nothing is touched), then applied only for the exact list the user confirmed.
// Every move is journaled in a manifest, so a crash leaves either the original or a recoverable bin entry.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, unlink } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { KINDS, instructionTarget, mcpTarget, restoreCheck, safeText, skillRid, skillTarget, tilde } from "./removable.mjs";

export const MAX_ITEMS = 200;
const ID_MAX = 300;
const PLAN_TTL_MS = 5 * 60_000;
const PLAN_CAP = 20;
const STALE_MOVING_MS = 30_000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_BIN_ENTRIES = 500;
const MEASURE_MAX_ENTRIES = 20_000;
const MEASURE_MAX_MS = 1500;
const BIN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const ACTIONS = new Set(["remove", "restore", "purge", "empty"]);

export class CleanupError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "CleanupError";
        this.code = code;
    }
}
const fail = (code, message) => new CleanupError(code, message);

// Raw system error text can contain paths or secrets, so only a fixed set of friendly messages is ever shown.
function fsWhy(e) {
    switch (e?.code) {
        case "EACCES":
        case "EPERM":
            return "Permission denied";
        case "EXDEV":
            return "The bin is on a different disk than this item";
        case "ENOSPC":
            return "The disk is full";
        case "EBUSY":
            return "In use by another process";
        case "ENOENT":
            return "No longer exists";
        case "EEXIST":
        case "ENOTEMPTY":
            return "Something already exists there";
        case "EROFS":
            return "The disk is read-only";
        default:
            return typeof e?.code === "string" && /^E[A-Z0-9]+$/.test(e.code) ? `File error (${e.code})` : "File error";
    }
}
const errWhy = (e) => (e instanceof CleanupError ? e.message : fsWhy(e));

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => (Object.hasOwn(o, k) ? Object.getOwnPropertyDescriptor(o, k).value : undefined);
const hash = (x) => createHash("sha256").update(x).digest("hex");
const clone = (v) => JSON.parse(JSON.stringify(v));

const lst = async (p) => {
    try {
        return await lstat(p, { bigint: true });
    } catch (e) {
        if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
        throw e;
    }
};
const typeOf = (st) => (st.isSymbolicLink() ? "l" : st.isDirectory() ? "d" : st.isFile() ? "f" : "?");
// Identity of the exact file system object that was planned; a swapped file or folder gets a different inode.
const fingerprint = (st) => `${typeOf(st)}:${st.dev}:${st.ino}`;
const label = (t) => (t === "l" ? "link" : t === "d" ? "folder" : "file");

async function privateDir(dir) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await lstat(dir);
    if (!st.isDirectory()) throw fail("failed", "The bin location is not a folder");
    if (st.mode & 0o077) await chmod(dir, 0o700).catch(() => {});
}

async function writeAtomic(file, text) {
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    try {
        const fh = await open(tmp, "wx", 0o600);
        try {
            await fh.writeFile(text);
            await fh.sync();
        } finally {
            await fh.close();
        }
        await rename(tmp, file);
    } catch (e) {
        await unlink(tmp).catch(() => {});
        throw e;
    }
}

// Size shown in the confirmation; capped so a huge folder cannot stall the dashboard. Never follows links.
async function measure(path) {
    const t0 = Date.now();
    const stack = [path];
    let bytes = 0;
    let files = 0;
    let seen = 0;
    let partial = false;
    while (stack.length) {
        if (++seen > MEASURE_MAX_ENTRIES || Date.now() - t0 > MEASURE_MAX_MS) {
            partial = true;
            break;
        }
        const p = stack.pop();
        try {
            const st = await lstat(p);
            if (st.isDirectory()) for (const n of await readdir(p)) stack.push(join(p, n));
            else {
                files++;
                bytes += st.size;
            }
        } catch {
            partial = true;
        }
    }
    return { bytes, files, partial };
}

async function insideRepo(file, home) {
    for (let d = dirname(file); d.startsWith(home + sep); d = dirname(d)) {
        if (await lst(join(d, ".git"))) return true;
    }
    return false;
}

async function readLock(roots) {
    try {
        const st = await stat(roots.skillLock);
        if (st.size > 5_000_000) return new Set();
        const json = JSON.parse(await readFile(roots.skillLock, "utf8"));
        return new Set(isPlain(json?.skills) ? Object.keys(json.skills) : []);
    } catch {
        return new Set();
    }
}

// ---- the personal MCP config ------------------------------------------------------------------------------------

function render(json, st) {
    let out = JSON.stringify(json, null, st.indent);
    if (st.eol === "\r\n") out = out.replace(/\n/g, "\r\n");
    if (st.finalEol) out += st.eol;
    return Buffer.concat([st.bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(out, "utf8")]);
}

async function readRaw(roots) {
    const shown = tilde(roots.mcpConfig, roots.home);
    let fh;
    try {
        fh = await open(roots.mcpConfig, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (e) {
        if (e.code === "ENOENT") throw fail("refused", `${shown} doesn't exist`);
        if (e.code === "ELOOP") throw fail("refused", `${shown} is a link — edit it by hand`);
        throw fail("failed", `Can't read ${shown}: ${fsWhy(e)}`);
    }
    try {
        const st = await fh.stat({ bigint: true });
        if (!st.isFile() || st.nlink > 1n) throw fail("refused", `${shown} is shared with another path — edit it by hand`);
        if (st.size > BigInt(MAX_FILE_BYTES)) throw fail("refused", `${shown} is too large to edit safely`);
        return { buf: await fh.readFile(), st };
    } finally {
        await fh.close();
    }
}

// Refuses anything that could not be written back byte for byte (comments, duplicate keys, escapes, odd layout),
// because the file holds credentials and a lossy rewrite would silently damage it.
async function readConfig(roots) {
    const shown = tilde(roots.mcpConfig, roots.home);
    const { buf, st } = await readRaw(roots);
    const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    let body;
    try {
        body = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(bom ? 3 : 0));
    } catch {
        throw fail("refused", `${shown} is not valid UTF-8`);
    }
    let json;
    try {
        json = JSON.parse(body);
    } catch {
        throw fail("refused", `${shown} is not valid JSON — fix it by hand`);
    }
    if (!isPlain(json) || !isPlain(json.mcpServers)) throw fail("refused", `${shown} has no "mcpServers" section`);
    const eol = body.includes("\r\n") ? "\r\n" : "\n";
    const style = { bom, eol, finalEol: body.endsWith(eol), indent: /^\{\r?\n([ \t]{1,10})"/.exec(body)?.[1] ?? "" };
    if (!render(json, style).equals(buf)) throw fail("refused", `${shown} uses formatting that can't be preserved exactly — edit it by hand`);
    return { json, style, hash: hash(buf), mode: Number(st.mode & 0o777n), dev: st.dev, ino: st.ino, keys: new Set(Object.keys(json.mcpServers)) };
}

// Never throws: a problem becomes the reason shown next to each MCP server.
export async function mcpConfig(roots) {
    try {
        return await readConfig(roots);
    } catch (e) {
        return { why: e instanceof CleanupError ? e.message : "The MCP config can't be read" };
    }
}

// Writes `next` over the config. If someone else changed the file in the meantime nothing is written; the
// remaining gap between that last check and the rename cannot be closed without a lock shared with Copilot.
async function commitConfig(roots, cfg, next) {
    const shown = tilde(roots.mcpConfig, roots.home);
    const out = render(next, cfg.style);
    let again;
    try {
        again = JSON.parse(new TextDecoder().decode(out.subarray(cfg.style.bom ? 3 : 0)));
    } catch {
        again = undefined;
    }
    if (JSON.stringify(again) !== JSON.stringify(next)) throw fail("failed", "Could not prepare the new MCP config");
    const tmp = `${roots.mcpConfig}.ai-ops-${randomBytes(4).toString("hex")}.tmp`;
    let created = false;
    try {
        const fh = await open(tmp, "wx", 0o600);
        created = true;
        try {
            await fh.writeFile(out);
            await fh.chmod(cfg.mode);
            await fh.sync();
        } finally {
            await fh.close();
        }
        const now = await readRaw(roots);
        if (hash(now.buf) !== cfg.hash || now.st.ino !== cfg.ino || now.st.dev !== cfg.dev) {
            throw fail("changed", `${shown} changed while it was being edited — nothing was written`);
        }
        await rename(tmp, roots.mcpConfig);
    } catch (e) {
        if (created) await unlink(tmp).catch(() => {});
        throw e instanceof CleanupError ? e : fail("failed", `Could not write ${shown}: ${fsWhy(e)}`);
    }
    const after = await readFile(roots.mcpConfig).catch(() => null);
    if (!after || !after.equals(out)) {
        const e = fail("failed", `${shown} was written but could not be verified — please check it`);
        e.committed = true;
        throw e;
    }
}

// ---- what can be removed ----------------------------------------------------------------------------------------

export async function inspectSkill(raw, roots) {
    const t = skillTarget(raw, roots);
    if (!t.ok) return { ok: false, why: t.why };
    const st = await lst(t.dir);
    if (!st) return { ok: false, gone: true, why: "Already removed from disk" };
    const type = typeOf(st);
    if (type !== "d" && type !== "l") return { ok: false, why: "Not a folder" };
    return { ok: true, path: t.dir, dirName: t.dirName, type: label(type), fingerprint: fingerprint(st), shared: t.shared };
}

export async function inspectInstruction(raw, roots) {
    const t = instructionTarget(raw, roots);
    if (!t.ok) return { ok: false, why: t.why };
    const st = await lst(t.file);
    if (!st) return { ok: false, gone: true, why: "Already removed from disk" };
    const type = typeOf(st);
    if (type !== "f" && type !== "l") return { ok: false, why: "Not a file" };
    if (await insideRepo(t.file, roots.home)) return { ok: false, why: "Part of a git repository — remove it with git" };
    return { ok: true, path: t.file, baseName: t.baseName, type: label(type), fingerprint: fingerprint(st), shared: t.shared };
}

export function inspectMcp(raw, cfg) {
    const t = mcpTarget(raw);
    if (!t.ok) return { ok: false, why: t.why };
    if (cfg.why) return { ok: false, why: cfg.why };
    if (!cfg.keys.has(t.key)) return { ok: false, gone: true, why: "No longer in your personal MCP config" };
    return { ok: true, type: "server", fingerprint: hash(JSON.stringify(own(cfg.json.mcpServers, t.key))) };
}

// ---- the bin on disk --------------------------------------------------------------------------------------------

const binId = () => `${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${randomBytes(4).toString("hex")}`;
const writeManifest = (dir, man) => writeAtomic(join(dir, "manifest.json"), JSON.stringify(man, null, 2) + "\n");
const discard = (dir) => rm(dir, { recursive: true, force: true }).catch(() => {});

async function newEntry(roots, fields) {
    await privateDir(roots.bin);
    const id = binId();
    const dir = join(roots.bin, id);
    await mkdir(dir, { mode: 0o700 });
    const man = { v: 1, id, ...fields, state: "moving", at: new Date().toISOString() };
    try {
        await writeManifest(dir, man);
    } catch (e) {
        await discard(dir);
        throw e;
    }
    return { id, dir, man };
}

const text = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;
function validManifest(m, id) {
    if (!isPlain(m) || m.v !== 1 || m.id !== id || !KINDS.includes(m.kind) || !text(m.name, 400) || !text(m.at, 40)) return false;
    if (m.state !== "moving" && m.state !== "removed") return false;
    if (m.kind === "mcp") return text(m.configKey, 400) && isPlain(m.value);
    return text(m.originalPath, 4096);
}

// One bin entry as {view, man, dir}. `view` is the only part that may be sent to the browser.
async function readEntry(roots, id) {
    const dir = join(roots.bin, id);
    const bad = (why) => ({ dir, view: { id, kind: "unknown", name: "Unreadable entry", state: "unreadable", where: "", type: "", bytes: 0, files: 0, warnings: [], restorable: false, why } });
    try {
        const st = await lst(dir);
        if (!st?.isDirectory()) return bad("Not a regular bin folder");
        const mf = await lst(join(dir, "manifest.json"));
        if (!mf?.isFile() || mf.size > BigInt(MAX_FILE_BYTES)) return bad("Missing or invalid manifest");
        const man = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
        if (!validManifest(man, id)) return bad("Invalid manifest");
        let why = null;
        if (man.state !== "removed") why = "Still being moved";
        else if (man.kind === "mcp") why = null;
        else if (!(await lst(join(dir, "payload")))) why = "Its contents are missing";
        else why = restoreCheck(man.kind, man.originalPath, roots);
        const where = man.kind === "mcp" ? `${tilde(roots.mcpConfig, roots.home)} → ${man.configKey}` : tilde(man.originalPath, roots.home);
        const num = (n) => (Number.isFinite(n) && n >= 0 ? n : 0);
        return {
            dir,
            man,
            view: {
                id,
                kind: man.kind,
                name: safeText(man.name, 120),
                state: man.state,
                at: safeText(man.at, 40),
                where: safeText(where, 300),
                type: typeof man.type === "string" ? safeText(man.type, 20) : "",
                bytes: num(man.bytes),
                files: num(man.files),
                warnings: Array.isArray(man.warnings) ? man.warnings.filter((w) => typeof w === "string").slice(0, 6).map((w) => safeText(w, 300)) : [],
                restorable: why === null,
                why,
            },
        };
    } catch {
        return bad("Unreadable manifest");
    }
}

// Finishes or discards moves that a crash left half done. Nothing that still holds data is ever deleted.
async function healEntries(roots, entries) {
    let cfg;
    let healed = false;
    for (const e of entries) {
        const { man, dir } = e;
        if (!man || man.state !== "moving" || !(Date.now() - Date.parse(man.at) > STALE_MOVING_MS)) continue;
        try {
            if (man.kind === "mcp") {
                cfg ??= await mcpConfig(roots);
                if (cfg.why) continue;
                const cur = own(cfg.json.mcpServers, man.configKey);
                if (cur !== undefined && JSON.stringify(cur) === JSON.stringify(man.value)) await discard(dir);
                else await writeManifest(dir, { ...man, state: "removed" });
            } else if (await lst(join(dir, "payload"))) {
                await writeManifest(dir, { ...man, state: "removed" });
            } else {
                await discard(dir);
            }
            healed = true;
        } catch {
            // left as it is; the next listing tries again
        }
    }
    return healed;
}

async function readAll(roots) {
    let names;
    try {
        names = await readdir(roots.bin);
    } catch (e) {
        if (e.code === "ENOENT" || e.code === "ENOTDIR") return [];
        throw e;
    }
    const ids = names.filter((n) => BIN_ID.test(n)).sort().reverse().slice(0, MAX_BIN_ENTRIES);
    const out = [];
    for (const id of ids) out.push(await readEntry(roots, id));
    return out;
}

export async function listBin(roots, { heal = false } = {}) {
    let entries = await readAll(roots);
    if (heal && (await healEntries(roots, entries))) entries = await readAll(roots);
    return entries;
}

async function purgeEntry(roots, id) {
    if (!BIN_ID.test(id)) throw fail("invalid", "Invalid bin item");
    const dir = join(roots.bin, id);
    const st = await lst(dir);
    if (!st) throw fail("unknown", "Already gone");
    if (!st.isDirectory()) throw fail("refused", "Not a regular bin folder — remove it by hand");
    const [realBin, realDir] = await Promise.all([realpath(roots.bin), realpath(dir)]);
    if (realDir !== join(realBin, id)) throw fail("refused", "Not inside the bin");
    try {
        await rm(dir, { recursive: true, force: true });
    } catch (e) {
        throw fail("failed", fsWhy(e));
    }
}

// Moves a skill folder or instruction file into the bin, journaling first and checking what moved afterwards.
async function removeFile(roots, f) {
    const entry = await newEntry(roots, { kind: f.kind, name: f.name, originalPath: f.path, type: f.type, bytes: f.bytes, files: f.files, fingerprint: f.fingerprint, warnings: f.warnings });
    const payload = join(entry.dir, "payload");
    try {
        const cur = await lst(f.path);
        if (!cur || fingerprint(cur) !== f.fingerprint) throw fail("changed", "Changed since you confirmed — nothing was moved");
        await rename(f.path, payload);
    } catch (e) {
        await discard(entry.dir);
        throw e instanceof CleanupError ? e : fail("failed", fsWhy(e));
    }
    const moved = await lst(payload);
    if (!moved || fingerprint(moved) !== f.fingerprint) {
        const back = !(await lst(f.path)) && (await rename(payload, f.path).then(() => true, () => false));
        if (back) await discard(entry.dir);
        throw fail("changed", back ? "It changed while being moved, so it was put back" : "It changed while being moved — check the bin");
    }
    entry.man.state = "removed";
    await writeManifest(entry.dir, entry.man).catch(() => {});
    return entry.id;
}

async function removeMcp(roots, ctx, items) {
    const done = [];
    const failed = [];
    const cfg = await ctx.config();
    const servers = await ctx.mcp();
    const staged = [];
    for (const f of items) {
        const info = cfg.why ? { ok: false, why: cfg.why } : inspectMcp(servers.find((s) => s?.name === f.id), cfg);
        if (!info.ok) failed.push({ f, why: info.why, code: "changed" });
        else if (info.fingerprint !== f.fingerprint) failed.push({ f, why: "Changed since you confirmed — nothing was moved", code: "changed" });
        else staged.push(f);
    }
    if (staged.length) {
        const entries = [];
        try {
            for (const f of staged) {
                entries.push(await newEntry(roots, { kind: "mcp", name: f.name, configKey: f.id, value: clone(own(cfg.json.mcpServers, f.id)), type: "server", bytes: 0, files: 0, warnings: f.warnings }));
            }
            for (const f of staged) delete cfg.json.mcpServers[f.id];
            await commitConfig(roots, cfg, cfg.json);
        } catch (e) {
            // A failed edit leaves the config as it was, so the staged copies are only duplicates of what is still there.
            if (!e.committed) await Promise.all(entries.map((x) => discard(x.dir)));
            for (const f of staged) failed.push({ f, why: errWhy(e), code: e.code ?? "failed" });
            return { done, failed };
        }
        for (const [i, f] of staged.entries()) {
            entries[i].man.state = "removed";
            await writeManifest(entries[i].dir, entries[i].man).catch(() => {});
            done.push({ f, binId: entries[i].id });
        }
    }
    return { done, failed };
}

async function putBack(payload, dest) {
    const st = await lst(payload);
    if (!st) throw fail("refused", "Its contents are missing");
    const t = typeOf(st);
    if (t === "d") return rename(payload, dest);
    if (t === "l") {
        await symlink(await readlink(payload), dest);
        return unlink(payload);
    }
    if (t !== "f") throw fail("refused", "Its contents are not what was removed");
    try {
        await link(payload, dest);
    } catch (e) {
        if (e.code === "EEXIST") throw e;
        await copyFile(payload, dest, constants.COPYFILE_EXCL);
    }
    return unlink(payload);
}

// Why a file or folder cannot go back where it came from right now, or null. A skill's own folder may be recreated.
async function destinationWhy(roots, man) {
    const dest = man.originalPath;
    if (await lst(dest)) return `Something already exists at ${safeText(tilde(dest, roots.home), 200)}`;
    if (man.kind === "instruction") {
        const parent = dirname(dest);
        if (!(await stat(parent).then((s) => s.isDirectory(), () => false))) return `${safeText(tilde(parent, roots.home), 200)} no longer exists`;
    }
    return null;
}

async function restoreEntry(roots, id) {
    const entry = await readEntry(roots, id);
    const { man, view } = entry;
    if (!man) throw fail("refused", view.why);
    if (!view.restorable) throw fail("refused", view.why);
    if (man.kind === "mcp") {
        const cfg = await readConfig(roots);
        if (Object.hasOwn(cfg.json.mcpServers, man.configKey)) throw fail("refused", `A server named "${safeText(man.configKey, 80)}" already exists in your MCP config`);
        Object.defineProperty(cfg.json.mcpServers, man.configKey, { value: clone(man.value), enumerable: true, writable: true, configurable: true });
        await commitConfig(roots, cfg, cfg.json);
    } else {
        const dest = man.originalPath;
        const blocked = await destinationWhy(roots, man);
        if (blocked) throw fail("refused", blocked);
        if (man.kind === "skill") await mkdir(dirname(dest), { recursive: true });
        try {
            await putBack(join(entry.dir, "payload"), dest);
        } catch (e) {
            throw e instanceof CleanupError ? e : fail(e.code === "EEXIST" || e.code === "ENOTEMPTY" ? "refused" : "failed", fsWhy(e));
        }
    }
    await discard(entry.dir);
    return man;
}

// ---- planning and applying --------------------------------------------------------------------------------------

function cleanItems(items, kinded) {
    if (!Array.isArray(items) || items.length === 0) throw fail("invalid", "Nothing selected");
    if (items.length > MAX_ITEMS) throw fail("invalid", `Select at most ${MAX_ITEMS} items at a time`);
    const seen = new Set();
    const out = [];
    for (const it of items) {
        const id = it?.id;
        const kind = kinded ? it?.kind : undefined;
        if (typeof id !== "string" || !id || id.length > ID_MAX || (kinded && !KINDS.includes(kind))) throw fail("invalid", "Invalid selection");
        if (!kinded && !BIN_ID.test(id)) throw fail("invalid", "Invalid bin item");
        const key = `${kind}\0${id}`;
        if (!seen.has(key)) {
            seen.add(key);
            out.push({ kind, id });
        }
    }
    return out;
}

const totalsOf = (rows) => {
    const ok = rows.filter((r) => r.ok);
    return { count: ok.length, blocked: rows.length - ok.length, bytes: ok.reduce((n, r) => n + r.bytes, 0), files: ok.reduce((n, r) => n + r.files, 0) };
};
const NOTICE_RUNNING = "Sessions that are already running may keep what they loaded, or fail to read files that were removed.";

// fresh(kind) lists skills, instructions or MCP servers straight from Copilot, never from a cache.
// exclusive(fn) runs fn alone, so a clean-up never overlaps a switch being flipped.
// changed({kinds, instructionIds}) tells Copilot to reload and returns notes about anything it could not do.
export function createCleanup({ roots, fresh, exclusive, changed, canWrite, scope }) {
    const plans = new Map();

    const sweep = () => {
        const now = Date.now();
        for (const [k, p] of plans) if (p.expires < now && !p.running) plans.delete(k);
        while (plans.size > PLAN_CAP) plans.delete(plans.keys().next().value);
    };

    async function writable() {
        if (!(await canWrite())) throw fail("no-session", "Cleaning up works inside the Copilot app only — ask a session to \"open AI ops\"");
    }

    // A slow or failing Copilot must read as that, not as an internal error or a file error, and its raw message is never shown.
    async function listed(kind, what) {
        try {
            return await fresh(kind);
        } catch (e) {
            if (e instanceof CleanupError) throw e;
            if (e?.code === "no-session") throw fail("no-session", "The session is not ready yet — try again in a moment");
            throw fail("failed", `Copilot could not list its ${what} just now — try again in a moment`);
        }
    }

    function makeCtx() {
        const memo = new Map();
        const once = (k, fn) => {
            if (!memo.has(k)) memo.set(k, fn());
            return memo.get(k);
        };
        return {
            skills: () => once("skills", () => listed("skills", "skills")),
            instructions: () => once("instructions", () => listed("instructions", "instruction files")),
            mcp: () => once("mcp", () => listed("mcp", "MCP servers")),
            config: () => once("config", () => mcpConfig(roots)),
            lock: () => once("lock", () => readLock(roots)),
        };
    }

    // Looks the item up in Copilot's own list and applies the safety rules; `detail` adds size and warnings.
    async function inspect(kind, id, ctx, detail) {
        let raw;
        let info;
        let name;
        if (kind === "skill") {
            raw = (await ctx.skills()).find((s) => typeof s?.path === "string" && skillRid(s.path) === id);
            if (raw) info = await inspectSkill(raw, roots);
            name = raw?.name;
        } else if (kind === "instruction") {
            raw = (await ctx.instructions()).find((s) => s?.id === id);
            if (raw) info = await inspectInstruction(raw, roots);
            name = raw?.label || (typeof raw?.sourcePath === "string" ? basename(raw.sourcePath) : "");
        } else {
            raw = (await ctx.mcp()).find((s) => s?.name === id);
            if (raw) info = inspectMcp(raw, await ctx.config());
            name = raw?.name;
        }
        if (!raw) return { ok: false, why: "No longer listed by Copilot", name: "Unknown item", warnings: [] };
        const out = { ...info, name: safeText(name || id, 120), warnings: [] };
        if (kind === "mcp") out.path = roots.mcpConfig;
        if (!out.ok || !detail) return out;
        if (kind === "mcp") {
            out.warnings.push("Its settings, including any keys or tokens, stay in the bin until you delete it forever");
        } else {
            if (out.shared) out.warnings.push(kind === "skill" ? "Shared folder: other AI tools that read it lose this skill too" : "Other AI tools may read this file too");
            if (kind === "skill" && (await ctx.lock()).has(out.dirName)) out.warnings.push("Listed in ~/.agents/.skill-lock.json (skills CLI); that file is left unchanged");
            if (out.type === "link") {
                const to = await readlink(out.path).catch(() => "");
                out.warnings.push(`Only the link is moved; it points to ${safeText(tilde(to, roots.home), 200) || "somewhere else"}`);
            }
            const size = await measure(out.path);
            out.bytes = size.bytes;
            out.files = size.files;
            if (size.partial) out.warnings.push("Size is approximate");
        }
        return out;
    }

    const rowOf = (kind, id, i) => ({
        kind,
        id,
        name: i.name,
        path: safeText(tilde(i.path ?? "", roots.home), 300),
        type: i.type ?? "",
        bytes: i.bytes ?? 0,
        files: i.files ?? 0,
        ok: !!i.ok,
        why: i.ok ? null : safeText(i.why, 200),
        warnings: (i.warnings ?? []).map((w) => safeText(w, 300)),
        shared: !!i.shared,
    });

    async function planRemove(items) {
        const picked = cleanItems(items, true);
        const ctx = makeCtx();
        const rows = [];
        const frozen = [];
        for (const { kind, id } of picked) {
            const info = await inspect(kind, id, ctx, true);
            rows.push(rowOf(kind, id, info));
            if (info.ok) frozen.push({ kind, id, name: info.name, path: info.path, type: info.type, bytes: info.bytes ?? 0, files: info.files ?? 0, fingerprint: info.fingerprint, warnings: info.warnings });
        }
        return { frozen, view: { action: "remove", items: rows, totals: totalsOf(rows), notices: [NOTICE_RUNNING] } };
    }

    async function planBin(action, items) {
        const entries = await listBin(roots, { heal: false });
        let picked;
        if (action === "empty") {
            picked = entries.slice(0, MAX_ITEMS).map((e) => ({ id: e.view.id }));
            if (!picked.length) throw fail("invalid", "The bin is empty");
        } else picked = cleanItems(items, false);
        const byId = new Map(entries.map((e) => [e.view.id, e]));
        const ctx = makeCtx();
        const rows = [];
        const frozen = [];
        for (const { id } of picked) {
            const e = byId.get(id);
            if (!e) {
                rows.push({ kind: "unknown", id, name: "Unknown item", path: "", type: "", bytes: 0, files: 0, ok: false, why: "No longer in the bin", warnings: [], shared: false });
                continue;
            }
            const v = e.view;
            let ok = true;
            let why = null;
            if (action === "restore") {
                ok = v.restorable;
                why = v.why;
                if (ok && e.man.kind === "mcp") {
                    const cfg = await ctx.config();
                    if (cfg.why) [ok, why] = [false, cfg.why];
                    else if (cfg.keys.has(e.man.configKey)) [ok, why] = [false, `A server named "${safeText(e.man.configKey, 80)}" already exists in your MCP config`];
                } else if (ok) {
                    const blocked = await destinationWhy(roots, e.man);
                    if (blocked) [ok, why] = [false, blocked];
                }
            }
            rows.push({ kind: v.kind, id, name: v.name, path: v.where, type: v.type, bytes: v.bytes, files: v.files, ok, why: ok ? null : why, warnings: v.warnings, shared: false });
            if (ok) frozen.push({ kind: v.kind, id, name: v.name });
        }
        const notices = action === "restore" ? [] : ["Deleting from the bin is permanent. These items can't be restored afterwards."];
        return { frozen, view: { action, items: rows, totals: totalsOf(rows), notices } };
    }

    async function plan(action, items) {
        if (!ACTIONS.has(action)) throw fail("invalid", "Unknown action");
        await writable();
        const sid = await scope();
        const built = action === "remove" ? await planRemove(items) : await planBin(action, items);
        if (!built.frozen.length) return { ...built.view, planId: null };
        sweep();
        const id = randomBytes(16).toString("hex");
        plans.set(id, { id, scope: sid, action, frozen: built.frozen, expires: Date.now() + PLAN_TTL_MS, promise: null, running: false, calls: 0 });
        return { ...built.view, planId: id, expiresInSec: PLAN_TTL_MS / 1000 };
    }

    async function run(p) {
        const ctx = makeCtx();
        const done = [];
        const failed = [];
        const kinds = new Set();
        const instructionIds = [];
        const bad = (f, e) => failed.push({ kind: f.kind, name: f.name, code: e?.code ?? "failed", why: errWhy(e) });
        if (p.action === "remove") {
            const mcp = [];
            for (const f of p.frozen) {
                if (f.kind === "mcp") {
                    mcp.push(f);
                    continue;
                }
                try {
                    const now = await inspect(f.kind, f.id, ctx, false);
                    if (!now.ok || now.path !== f.path || now.fingerprint !== f.fingerprint) throw fail("changed", now.ok ? "Changed since you confirmed — nothing was moved" : now.why);
                    const binIdOf = await removeFile(roots, f);
                    done.push({ kind: f.kind, name: f.name, binId: binIdOf });
                    kinds.add(f.kind);
                    if (f.kind === "instruction") instructionIds.push(f.id);
                } catch (e) {
                    bad(f, e);
                }
            }
            if (mcp.length) {
                try {
                    const r = await removeMcp(roots, ctx, mcp);
                    for (const d of r.done) done.push({ kind: "mcp", name: d.f.name, binId: d.binId });
                    for (const x of r.failed) failed.push({ kind: "mcp", name: x.f.name, code: x.code, why: safeText(x.why, 300) });
                    if (r.done.length) kinds.add("mcp");
                } catch (e) {
                    for (const f of mcp) bad(f, e);
                }
            }
        } else {
            for (const f of p.frozen) {
                try {
                    if (p.action === "restore") {
                        const man = await restoreEntry(roots, f.id);
                        kinds.add(man.kind);
                    } else await purgeEntry(roots, f.id);
                    done.push({ kind: f.kind, name: f.name });
                } catch (e) {
                    bad(f, e);
                }
            }
        }
        let notes = [];
        if (kinds.size) {
            try {
                notes = (await changed({ action: p.action, kinds: [...kinds], instructionIds })) ?? [];
            } catch {
                notes = ["Copilot could not be told to reload; it may keep listing these items until its next session"];
            }
        }
        return { action: p.action, done, failed, notes };
    }

    // Each plan runs at most once; asking again returns the stored result instead of repeating the change.
    function apply(planId) {
        sweep();
        const p = typeof planId === "string" ? plans.get(planId) : undefined;
        if (!p || (!p.promise && p.expires < Date.now())) return Promise.reject(fail("expired", "This confirmation expired — start again"));
        if (!p.promise) {
            p.running = true;
            p.promise = (async () => {
                try {
                    await writable();
                    if ((await scope()) !== p.scope) throw fail("expired", "The session changed — start again");
                    return await exclusive(() => run(p));
                } finally {
                    p.running = false;
                }
            })();
        }
        const nth = ++p.calls;
        return p.promise.then((r) => ({ ...r, replayed: nth > 1 }));
    }

    async function bin() {
        const write = !!(await canWrite());
        const entries = write ? await exclusive(() => listBin(roots, { heal: true })) : await listBin(roots, { heal: false });
        const items = entries.map((e) => e.view);
        return { canWrite: write, items, count: items.length, bytes: items.reduce((n, i) => n + i.bytes, 0) };
    }

    // A cheap read-only count for the report; unlike bin() it never repairs or waits for other changes.
    async function summary() {
        const entries = await listBin(roots, { heal: false });
        return { count: entries.length, bytes: entries.reduce((n, e) => n + e.view.bytes, 0) };
    }

    return { plan, apply, bin, summary };
}
