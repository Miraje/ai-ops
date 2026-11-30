import { readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { SESSION_STATE, isUuid, mapLimit } from "./util.mjs";

const LOCK_RE = /^inuse\.(\d+)\.lock$/;

export function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return !!e && e.code === "EPERM";
    }
}

/** Map<sessionId, number[]> of live runtime pids that hold a lock file for the session. */
export async function scanLocks() {
    const out = new Map();
    let names;
    try {
        names = (await readdir(SESSION_STATE)).filter(isUuid);
    } catch {
        return out;
    }
    await mapLimit(names, 48, async (id) => {
        let files;
        try {
            files = await readdir(join(SESSION_STATE, id));
        } catch {
            return;
        }
        for (const f of files) {
            const m = LOCK_RE.exec(f);
            if (!m) continue;
            const pid = Number(m[1]);
            if (!pidAlive(pid)) continue;
            const list = out.get(id);
            if (list) list.push(pid);
            else out.set(id, [pid]);
        }
    });
    return out;
}

export function etimeToSec(s) {
    const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s || "");
    if (!m) return 0;
    return (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/** Map<pid, {pid, ppid, rssKb, cpu, uptimeSec, command}> for the given pids (best effort; empty on Windows). */
export function psInfo(pids) {
    return new Promise((resolve) => {
        const map = new Map();
        if (!pids.length || process.platform === "win32") return resolve(map);
        execFile(
            "ps",
            ["-o", "pid=,ppid=,rss=,pcpu=,etime=,command=", "-p", pids.join(",")],
            { timeout: 4000, maxBuffer: 1 << 20 },
            (_err, stdout) => {
                // ps exits non-zero when some pids are gone but still prints the others.
                for (const line of String(stdout || "").split("\n")) {
                    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.*)$/.exec(line);
                    if (!m) continue;
                    map.set(Number(m[1]), {
                        pid: Number(m[1]),
                        ppid: Number(m[2]),
                        rssKb: Number(m[3]),
                        cpu: parseFloat(m[4]),
                        uptimeSec: etimeToSec(m[5]),
                        command: m[6],
                    });
                }
                resolve(map);
            },
        );
    });
}

export function runtimeKind(command) {
    if (/--headless/.test(command)) return "headless";
    if (/--server/.test(command)) return "server";
    return "cli";
}

export const looksLikeCopilot = (command) => /copilot/i.test(command || "");
