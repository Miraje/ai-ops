// Tests for the HTTP layer in lib/server.mjs: who may call the API, request limits and the clean-up routes. Run: node --test
import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { existsSync, rmSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillRid } from "../lib/removable.mjs";
import { CANARY, cleanupData, mockSession, rootsIn, skillPath, writeCleanupFiles } from "./helpers.mjs";

// The dashboard reads COPILOT_HOME once, when it is first loaded, so point it at an empty folder before that.
// It is removed on exit because the dashboard's debounced snapshot writer can still create a folder after the last test.
const HOME = await mkdtemp(join(tmpdir(), "aiops-srv-"));
process.env.COPILOT_HOME = join(HOME, ".copilot");
process.on("exit", () => rmSync(HOME, { recursive: true, force: true }));
const { createDashboard } = await import("../lib/server.mjs");

let seq = 0;

/** Starts a dashboard over a mock session, with every file it may touch inside a temporary folder. */
async function start({ standalone = false } = {}) {
    const dir = await mkdtemp(join(HOME, "t-"));
    const roots = rootsIn(dir);
    await writeCleanupFiles(roots);
    const { st, session } = mockSession(cleanupData(roots));
    session.sessionId = `sess-${++seq}`;
    const dash = createDashboard(() => (standalone ? null : session), { standalone, roots });
    const url = new URL(await dash.attach("panel"));
    return { dir, roots, st, session, dash, port: Number(url.port), base: url.pathname, rid: skillRid(skillPath(roots, "demo")) };
}

async function withDashboard(opts, run) {
    const t = await start(opts);
    try {
        await run(t);
    } finally {
        await t.dash.shutdown();
        await rm(t.dir, { recursive: true, force: true });
    }
}

// What the page itself sends with a POST.
const page = (t) => ({ origin: `http://127.0.0.1:${t.port}`, "sec-fetch-site": "same-origin" });

function call(t, method, path, { headers = {}, body, host } = {}) {
    const data = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    const head = { host: host || `127.0.0.1:${t.port}`, ...(data === null ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(data) }), ...headers };
    return new Promise((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: t.port, method, path: t.base + path, headers: head }, (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf8");
                let json;
                try {
                    json = JSON.parse(text);
                } catch {
                    /* not JSON */
                }
                resolve({ status: res.statusCode, text, json });
            });
        });
        req.on("error", reject);
        if (data !== null) req.write(data);
        req.end();
    });
}

const get = (t, path, headers) => call(t, "GET", path, { headers });
const post = (t, path, body, headers = page(t)) => call(t, "POST", path, { body, headers });
const plan = (t, action, items) => post(t, "api/cleanup/plan", { action, items });
const apply = (t, planId, headers) => post(t, "api/cleanup/apply", { planId }, headers);
const bin = async (t) => (await get(t, "api/cleanup/bin")).json;

test("only the page itself may change files", () =>
    withDashboard({}, async (t) => {
        const planned = await plan(t, "remove", [{ kind: "skill", id: t.rid }]);
        assert.equal(planned.status, 200);
        const origin = page(t).origin;
        const refused = {
            "no Origin": { "sec-fetch-site": "same-origin" },
            "another site's Origin": { origin: "http://evil.example", "sec-fetch-site": "same-origin" },
            "another local port": { origin: `http://127.0.0.1:${t.port + 1}`, "sec-fetch-site": "same-origin" },
            "a cross-site request": { origin, "sec-fetch-site": "cross-site" },
            "no fetch metadata": { origin },
        };
        for (const [why, headers] of Object.entries(refused)) {
            assert.equal((await apply(t, planned.json.planId, headers)).status, 403, why);
            assert.equal((await plan(t, "remove", [{ kind: "skill", id: t.rid }]).then((r) => r.status)), 200, "sanity: the page can still plan");
        }
        assert.equal((await call(t, "POST", "api/cleanup/apply", { body: { planId: planned.json.planId }, headers: page(t), host: "evil.example" })).status, 403, "a foreign Host is refused");
        assert.ok(existsSync(skillPath(t.roots, "demo")), "nothing was removed by the refused calls");

        assert.equal((await apply(t, planned.json.planId)).status, 200);
        assert.ok(!existsSync(skillPath(t.roots, "demo")));
    }));

test("reading the bin and the report stays as open as before", () =>
    withDashboard({}, async (t) => {
        assert.equal((await get(t, "api/cleanup/bin")).status, 200);
        assert.equal((await get(t, "api/cleanup/bin", { "sec-fetch-site": "cross-site" })).status, 403);
        assert.equal((await get(t, "api/health")).status, 200);
    }));

test("request bodies are limited, with more room for a clean-up than for a switch", () =>
    withDashboard({}, async (t) => {
        const long = (n) => ({ kind: "skill", id: "x".repeat(n) });
        assert.equal((await post(t, "api/toggle", { kind: "skill", name: "x".repeat(5000), enabled: true })).status, 413);
        const medium = await plan(t, "remove", Array.from({ length: 150 }, () => long(40)));
        assert.equal(medium.status, 200, "a long list fits");
        assert.equal(medium.json.planId, null, "nothing in it exists, so there is nothing to confirm");
        assert.equal((await post(t, "api/cleanup/plan", { action: "remove", items: [long(70_000)] })).status, 413);
        assert.equal((await call(t, "POST", "api/cleanup/plan", { body: "{}", headers: { ...page(t), "content-type": "text/plain" } })).status, 415);
    }));

test("bad clean-up requests are told what is wrong", () =>
    withDashboard({}, async (t) => {
        const status = async (promise) => (await promise).status;
        assert.equal(await status(plan(t, 5, [])), 400, "action must be text");
        assert.equal(await status(plan(t, "explode", [{ id: "x" }])), 400, "unknown action");
        assert.equal(await status(post(t, "api/cleanup/plan", { action: "remove", items: "demo" })), 400, "items must be a list");
        assert.equal(await status(plan(t, "remove", [])), 400, "nothing selected");
        assert.equal(await status(plan(t, "remove", [{ kind: "agent", id: "x" }])), 400, "kind is not one we remove");
        assert.equal(await status(post(t, "api/cleanup/plan", "{not json")), 400);
        assert.equal(await status(apply(t, undefined)), 400, "a plan id is required");
        assert.equal(await status(apply(t, "../../etc/passwd")), 400, "and it must look like one");
        assert.equal(await status(apply(t, "0".repeat(32))), 410, "a plan nobody made has expired");
        assert.equal(await status(get(t, "api/cleanup/plan")), 405);
        assert.equal(await status(post(t, "api/cleanup/bin", {})), 405);
        assert.equal(await status(post(t, "api/cleanup/nothing", {})), 404);
    }));

test("a Copilot that does not answer is reported in words, on both the plan and the apply request", () =>
    withDashboard({}, async (t) => {
        const listSkills = t.session.rpc.skills.list;
        const down = async () => {
            throw new Error(`rpc closed ${CANARY}`);
        };

        t.session.rpc.skills.list = down;
        const refused = await plan(t, "remove", [{ kind: "skill", id: t.rid }]);
        assert.equal(refused.status, 502);
        assert.match(refused.json.error, /try again/);
        assert.ok(!refused.text.includes(CANARY));

        t.session.rpc.skills.list = listSkills;
        const ok = await plan(t, "remove", [{ kind: "skill", id: t.rid }]);
        assert.equal(ok.status, 200);
        t.session.rpc.skills.list = down;
        const res = await apply(t, ok.json.planId);
        assert.equal(res.status, 200);
        assert.equal(res.json.done.length, 0);
        assert.equal(res.json.failed.length, 1);
        assert.match(res.json.failed[0].why, /try again/);
        assert.ok(!res.text.includes(CANARY));
        assert.ok(existsSync(skillPath(t.roots, "demo")), "nothing was moved");
    }));

test("a dashboard outside the app can look at the bin but not remove anything", () =>
    withDashboard({ standalone: true }, async (t) => {
        const listing = await get(t, "api/cleanup/bin");
        assert.equal(listing.status, 200);
        assert.equal(listing.json.canWrite, false);
        const refused = await plan(t, "remove", [{ kind: "skill", id: t.rid }]);
        assert.equal(refused.status, 409);
        assert.match(refused.json.error, /Copilot app/);
        assert.ok(existsSync(skillPath(t.roots, "demo")));
        assert.equal((await get(t, "api/context?days=0")).json.cleanup.canRemove, false);
    }));

test("remove, restore and empty the bin through the API, without leaking anything private", () =>
    withDashboard({}, async (t) => {
        const seen = [];
        const keep = (r) => {
            seen.push(r.text);
            return r;
        };
        const demo = skillPath(t.roots, "demo");
        const items = [
            { kind: "skill", id: t.rid },
            { kind: "instruction", id: "user:claude" },
            { kind: "mcp", id: "m1" },
        ];

        // The report says what can be removed and how much waits in the bin.
        const before = keep(await get(t, "api/context?days=0")).json;
        assert.deepEqual(before.cleanup, { canRemove: true, bin: { count: 0, bytes: 0 } });
        const row = before.skills.rows.find((r) => r.name === "demo");
        assert.deepEqual([row.rid, row.removable], [t.rid, true]);
        assert.equal(before.skills.rows.find((r) => r.name === "built").removable, false, "built-in skills stay");
        assert.equal(before.mcp.find((m) => m.name === "m1").removable, true);
        assert.equal(before.mcp.find((m) => m.name === "ws").removable, false, "workspace servers are not in the user's config");

        // Planning changes nothing.
        const planned = keep(await plan(t, "remove", items));
        assert.equal(planned.status, 200);
        assert.deepEqual([planned.json.totals.count, planned.json.totals.blocked], [3, 0]);
        assert.match(planned.json.planId, /^[0-9a-f]{32}$/);
        assert.ok(existsSync(demo));
        assert.match(await readFile(t.roots.mcpConfig, "utf8"), /"m1"/);

        const done = keep(await apply(t, planned.json.planId));
        assert.equal(done.status, 200);
        assert.equal(done.json.done.length, 3);
        assert.deepEqual(done.json.failed, []);
        assert.ok(!existsSync(demo));
        assert.ok(!existsSync(join(t.roots.home, ".claude", "CLAUDE.md")));
        const config = JSON.parse(await readFile(t.roots.mcpConfig, "utf8"));
        assert.deepEqual(Object.keys(config.mcpServers), ["other"]);

        // A second click on Confirm gets the first answer back and moves nothing twice.
        const again = keep(await apply(t, planned.json.planId));
        assert.equal(again.json.replayed, true);
        assert.deepEqual(again.json.done, done.json.done);

        // The report is not served from before the change.
        const after = keep(await get(t, "api/context?days=0")).json;
        assert.equal(after.cleanup.bin.count, 3);
        assert.ok(after.cleanup.bin.bytes > 0);
        assert.equal(after.skills.rows.find((r) => r.name === "demo"), undefined, "Copilot no longer lists the removed skill");

        const listed = keep(await get(t, "api/cleanup/bin")).json;
        assert.equal(listed.count, 3);
        assert.deepEqual(listed.items.map((i) => i.kind).sort(), ["instruction", "mcp", "skill"]);
        assert.ok(listed.items.every((i) => i.restorable));

        // Put everything back.
        const back = keep(await plan(t, "restore", listed.items.map((i) => ({ id: i.id }))));
        assert.equal(back.status, 200);
        assert.equal((keep(await apply(t, back.json.planId))).json.done.length, 3);
        assert.equal(await readFile(demo, "utf8"), "---\nname: demo\n---\nbody of demo\n");
        assert.equal(await readFile(join(t.roots.home, ".claude", "CLAUDE.md"), "utf8"), "# my rules\n");
        assert.deepEqual(Object.keys(JSON.parse(await readFile(t.roots.mcpConfig, "utf8")).mcpServers).sort(), ["m1", "other"]);
        assert.equal((await bin(t)).count, 0);

        // Remove another skill and empty the bin for good.
        const other = skillPath(t.roots, "other");
        const second = keep(await plan(t, "remove", [{ kind: "skill", id: skillRid(other) }]));
        assert.equal((await apply(t, second.json.planId)).status, 200);
        assert.ok(!existsSync(other));
        const emptying = keep(await plan(t, "empty"));
        assert.equal(emptying.json.totals.count, 1);
        assert.equal(keep(await apply(t, emptying.json.planId)).json.done.length, 1);
        assert.equal((await bin(t)).count, 0);
        assert.deepEqual(await readdir(t.roots.bin), []);
        assert.ok(!existsSync(other), "what was deleted for good is gone");

        for (const text of seen) {
            assert.ok(!text.includes(CANARY), "no secret from the MCP config");
            assert.ok(!text.includes(t.dir), "no absolute path of the temporary home");
        }
    }));
