// Tests for the on/off switches and the clean-up wiring in lib/live.mjs, run against a mock Copilot session. Run: node --test
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLive, ToggleError, validId } from "../lib/live.mjs";
import { skillRid } from "../lib/removable.mjs";
import { CANARY, MCP_CONFIG, cleanupData, delay, mockSession, rootsIn, skillPath, writeCleanupFiles } from "./helpers.mjs";

async function setup(over) {
    const dir = await mkdtemp(join(tmpdir(), "aiops-test-"));
    const stateFile = join(dir, "toggles.json");
    const roots = rootsIn(dir);
    const { st, session } = mockSession(typeof over === "function" ? over(roots) : over);
    const live = createLive(() => session, { stateFile, roots });
    return { dir, roots, stateFile, st, session, live, done: () => rm(dir, { recursive: true, force: true }) };
}

const code = (c) => (e) => e instanceof ToggleError && e.code === c;

test("validId", () => {
    assert.equal(validId("ok"), true);
    assert.equal(validId(""), false);
    assert.equal(validId("a\nb"), false);
    assert.equal(validId("x".repeat(301)), false);
    assert.equal(validId(5), false);
});

test("instruction off/on sends the full exclusion list incl. startsOff files, and persists", async () => {
    const t = await setup();
    try {
        const r = await t.live.setInstruction("repo:a", false);
        assert.deepEqual(r, { effective: null });
        assert.deepEqual(t.st.updates.at(-1), { disabledInstructionSources: ["repo:a", "repo:b"] });
        const saved = JSON.parse(await readFile(t.stateFile, "utf8"));
        assert.deepEqual(saved.sessions["sess-1"].instructionsOff, ["repo:a"]);

        const rows = await t.live.instructionState();
        const by = Object.fromEntries(rows.map((x) => [x.id, x]));
        assert.equal(by["repo:a"].enabled, false);
        assert.equal(by["repo:b"].enabled, false);
        assert.equal(by["repo:b"].startsOff, true);
        assert.equal(by["repo:c"].enabled, true);
        assert.equal(by["repo:a"].tokens, 100);
        assert.deepEqual(by["repo:a"].applyTo, ["**/*.js"]);

        await t.live.setInstruction("repo:c", false);
        assert.deepEqual(t.st.updates.at(-1), { disabledInstructionSources: ["repo:a", "repo:c", "repo:b"] });

        await t.live.setInstruction("repo:a", true);
        assert.deepEqual(t.st.updates.at(-1), { disabledInstructionSources: ["repo:c", "repo:b"] });
        await t.live.setInstruction("repo:c", true);
        assert.deepEqual(t.st.updates.at(-1), { disabledInstructionSources: ["repo:b"] });
        const saved2 = JSON.parse(await readFile(t.stateFile, "utf8"));
        assert.deepEqual(saved2.sessions, {});
    } finally {
        await t.done();
    }
});

test("startsOff files are locked, unknown ids rejected, nothing sent", async () => {
    const t = await setup();
    try {
        await assert.rejects(t.live.setInstruction("repo:b", true), code("locked"));
        await assert.rejects(t.live.setInstruction("repo:b", false), code("locked"));
        await assert.rejects(t.live.setInstruction("nope", false), code("unknown"));
        assert.equal(t.st.updates.length, 0);
    } finally {
        await t.done();
    }
});

test("a failing or refused update rolls the saved state back", async () => {
    const t = await setup();
    try {
        t.st.updateImpl = async () => {
            throw new Error("rpc down");
        };
        await assert.rejects(t.live.setInstruction("repo:a", false), code("failed"));
        assert.deepEqual(await t.live.instructionState().then((r) => r.map((x) => [x.id, x.enabled])), [["repo:a", true], ["repo:b", false], ["repo:c", true]]);

        t.st.updateImpl = async () => ({ success: false });
        await assert.rejects(t.live.setInstruction("repo:a", false), code("failed"));
        const rows = await t.live.instructionState();
        assert.equal(rows.find((x) => x.id === "repo:a").enabled, true);

        t.st.updateImpl = async () => ({ success: true });
        await t.live.setInstruction("repo:a", false);
        assert.equal((await t.live.instructionState()).find((x) => x.id === "repo:a").enabled, false);
    } finally {
        await t.done();
    }
});

test("concurrent clicks are applied one at a time and none is lost", async () => {
    const t = await setup();
    try {
        t.st.updateImpl = async () => {
            await delay(30);
            return { success: true };
        };
        await Promise.all([t.live.setInstruction("repo:a", false), t.live.setInstruction("repo:c", false)]);
        assert.equal(t.st.updates.length, 2);
        assert.deepEqual(t.st.updates[0], { disabledInstructionSources: ["repo:a", "repo:b"] });
        assert.deepEqual(new Set(t.st.updates[1].disabledInstructionSources), new Set(["repo:a", "repo:c", "repo:b"]));
        const saved = JSON.parse(await readFile(t.stateFile, "utf8"));
        assert.deepEqual(new Set(saved.sessions["sess-1"].instructionsOff), new Set(["repo:a", "repo:c"]));
    } finally {
        await t.done();
    }
});

test("restore() puts the remembered list back after a restart, and does nothing without one", async () => {
    const t = await setup();
    try {
        assert.equal(await t.live.restore(), false);
        assert.equal(t.st.updates.length, 0);
        await t.live.setInstruction("repo:a", false);
        t.st.updates.length = 0;
        const again = createLive(() => t.session, { stateFile: t.stateFile, roots: t.roots });
        assert.equal(await again.restore(), true);
        assert.deepEqual(t.st.updates, [{ disabledInstructionSources: ["repo:a", "repo:b"] }]);
    } finally {
        await t.done();
    }
});

test("an id that is switched off but no longer listed can still be switched on", async () => {
    const t = await setup();
    try {
        await t.live.setInstruction("repo:a", false);
        t.st.sources = t.st.sources.filter((s) => s.id !== "repo:a");
        t.live.forget("instructions");
        const rows = await t.live.instructionState();
        const gone = rows.find((x) => x.id === "repo:a");
        assert.equal(gone.unlisted, true);
        assert.equal(gone.enabled, false);
        await t.live.setInstruction("repo:a", true);
        assert.equal((await t.live.instructionState()).some((x) => x.id === "repo:a"), false);
    } finally {
        await t.done();
    }
});

test("skills: result is read back; an error that still left the state as asked is not an error", async () => {
    const t = await setup();
    try {
        assert.deepEqual(await t.live.setSkill("s1", false), { effective: false });
        assert.deepEqual(await t.live.setSkill("s2", true), { effective: true });
        await assert.rejects(t.live.setSkill("nope", true), code("unknown"));

        t.st.skillFail = true;
        await assert.rejects(t.live.setSkill("s1", true), code("failed"));

        // the call throws, but the skill is already in the requested state -> success
        assert.deepEqual(await t.live.setSkill("s1", false), { effective: false });
        t.st.skillFail = false;

        // the call "succeeds" but nothing changed -> caller sees effective !== enabled
        t.st.skillSilentFail = true;
        assert.deepEqual(await t.live.setSkill("s1", true), { effective: false });
    } finally {
        await t.done();
    }
});

test("mcp: enable/disable reads the configured state back", async () => {
    const t = await setup();
    try {
        assert.deepEqual(await t.live.setMcp("m1", false), { effective: false });
        assert.deepEqual(await t.live.setMcp("m2", true), { effective: true });
        await assert.rejects(t.live.setMcp("zzz", true), code("unknown"));
        t.st.mcpFail = true;
        await assert.rejects(t.live.setMcp("m1", true), code("failed"));
    } finally {
        await t.done();
    }
});

test("standalone or session-less: nothing can be switched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aiops-test-"));
    try {
        const roots = rootsIn(dir);
        const sa = createLive(() => null, { stateFile: join(dir, "t.json"), standalone: true, roots });
        assert.equal(sa.canToggle(), false);
        await assert.rejects(sa.setSkill("s1", false), code("no-session"));
        await assert.rejects(sa.setMcp("m1", false), code("no-session"));
        await assert.rejects(sa.setInstruction("a", false), code("no-session"));
        assert.equal(await sa.restore(), false);
        const none = createLive(() => null, { stateFile: join(dir, "t.json"), roots });
        assert.equal(none.canToggle(), false);
        await assert.rejects(none.setSkill("s1", false), code("no-session"));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("forget() makes an in-flight read unable to put stale data back in the cache", async () => {
    const t = await setup({ sourcesDelay: 60 });
    try {
        const first = t.live.instructions();
        await delay(10);
        t.live.forget("instructions");
        await first;
        assert.equal(t.st.sourcesCalls, 1);
        t.st.sourcesDelay = 0;
        await t.live.instructions();
        assert.equal(t.st.sourcesCalls, 2, "stale result must not be served from cache");
        await t.live.instructions();
        assert.equal(t.st.sourcesCalls, 2, "fresh result is cached");
    } finally {
        await t.done();
    }
});

test("toggles file keeps only ids, mode 0600", async () => {
    const t = await setup();
    try {
        await t.live.setInstruction("repo:a", false);
        assert.equal((await stat(t.stateFile)).mode & 0o777, 0o600);
        const raw = await readFile(t.stateFile, "utf8");
        // neither the file's text (all "x") nor its path is stored
        assert.equal(raw.includes("xxxx"), false);
        assert.equal(raw.includes("/x/a.md"), false);
    } finally {
        await t.done();
    }
});

test("the dashboard never asks Copilot to rebuild its tool list", async () => {
    const t = await setup({ toolsReady: true });
    try {
        assert.equal((await t.live.tools()).length, 2);
        await t.live.setSkill("s1", false);
        await t.live.setMcp("m1", false);
        await t.live.tools();
        assert.equal(t.st.initCalls, 0);
    } finally {
        await t.done();
    }
});

test("while Copilot's list is empty the last one stays, flagged stale, and the real one comes back", async () => {
    const t = await setup({ toolsReady: true });
    try {
        assert.equal((await t.live.tools()).length, 2);
        assert.equal(t.live.toolsStale(), false);
        await t.live.setSkill("s1", false);
        assert.equal(t.st.toolsReady, false);
        const during = await t.live.tools();
        assert.equal(during.length, 2, "the last list is still shown");
        assert.equal(t.live.toolsStale(), true);
        assert.deepEqual(t.live.errors(), {}, "an empty list is not an RPC error");

        const reads = [];
        const orig = t.session.rpc.tools.getCurrentMetadata;
        t.session.rpc.tools.getCurrentMetadata = async () => (reads.push(1), orig());
        await t.live.tools();
        await t.live.tools();
        assert.equal(reads.length, 0, "inside the retry window the answer is reused");

        t.st.toolsReady = true;
        t.st.toolMeta = [{ name: "bash", description: "run", input_schema: {}, deferLoading: true }];
        t.live.forget("tools");
        const after = await t.live.tools();
        assert.equal(after.length, 1);
        assert.equal(after[0].deferred, true);
        assert.equal(t.live.toolsStale(), false);
    } finally {
        await t.done();
    }
});

test("an empty list is looked at again soon rather than cached for the full TTL", async () => {
    const t = await setup({ toolsReady: true });
    try {
        await t.live.tools();
        t.st.toolsReady = false;
        t.live.forget("tools");
        await t.live.tools();
        assert.equal(t.live.toolsStale(), true);
        t.st.toolsReady = true;
        await delay(3100);
        await t.live.tools();
        assert.equal(t.live.toolsStale(), false, "picked up again after the short retry window, not the 20 s TTL");
    } finally {
        await t.done();
    }
});

test("with no earlier list, or after a change of session, an empty answer is just empty", async () => {
    const t = await setup();
    try {
        assert.deepEqual(await t.live.tools(), []);
        assert.equal(t.live.toolsStale(), false);
        t.st.toolsReady = true;
        t.live.forget("tools");
        assert.equal((await t.live.tools()).length, 2);
        t.st.toolsReady = false;
        t.session.sessionId = "sess-2";
        t.live.forget("tools");
        assert.deepEqual(await t.live.tools(), [], "another session's list is never shown");
        assert.equal(t.live.toolsStale(), false);
    } finally {
        await t.done();
    }
});

test("switches work on a session whose tool calls are missing or empty", async () => {
    const t = await setup();
    try {
        delete t.session.rpc.tools.initializeAndValidate;
        assert.deepEqual(await t.live.setSkill("s1", false), { effective: false });
        assert.deepEqual(await t.live.setMcp("m1", false), { effective: false });
        assert.deepEqual(await t.live.tools(), []);
    } finally {
        await t.done();
    }
});

// ---- cleaning up (the bin itself is tested in cleanup.test.mjs) ---------------------------------------------------

// A personal skill folder, a personal instruction file and an MCP config, all inside the temporary home.
async function cleanupSetup(extra = {}) {
    const t = await setup((roots) => cleanupData(roots, extra));
    await writeCleanupFiles(t.roots);
    return { ...t, skill: (name) => skillPath(t.roots, name) };
}

const remove = async (live, items) => {
    const plan = await live.planCleanup("remove", items);
    assert.ok(plan.planId, "the plan has something to apply");
    return live.applyCleanup(plan.planId);
};

test("rows say what can be removed and why not, and never carry a path or a fingerprint", async () => {
    const t = await cleanupSetup();
    try {
        const skills = await t.live.skills();
        const demo = skills.find((k) => k.name === "demo");
        assert.equal(demo.removable, true);
        assert.equal(demo.why, "");
        assert.equal(demo.gone, false);
        assert.equal(demo.rid, skillRid(t.skill("demo")));
        const built = skills.find((k) => k.name === "built");
        assert.equal(built.removable, false);
        assert.match(built.why, /Built into Copilot/);
        assert.equal(built.rid, "");
        assert.ok(skills.every((k) => !("path" in k) && !("fingerprint" in k)));

        const rows = await t.live.instructionState();
        const mine = rows.find((i) => i.id === "user:claude");
        assert.equal(mine.removable, true);
        assert.equal(mine.path, "~/.claude/CLAUDE.md");
        const repo = rows.find((i) => i.id === "repo:a");
        assert.equal(repo.removable, false);
        assert.match(repo.why, /repository|project/i);

        const servers = await t.live.mcp();
        assert.equal(servers.find((m) => m.name === "m1").removable, true);
        const ws = servers.find((m) => m.name === "ws");
        assert.equal(ws.removable, false);
        assert.match(ws.why, /workspace/i);

        assert.equal(JSON.stringify([skills, rows, servers]).includes(CANARY), false, "no MCP secret in any row");
    } finally {
        await t.done();
    }
});

test("an item that is no longer on disk is flagged gone, not removable", async () => {
    const t = await cleanupSetup();
    try {
        await rm(join(t.roots.skillRoots[0], "demo"), { recursive: true });
        await writeFile(t.roots.mcpConfig, JSON.stringify({ mcpServers: { other: { url: "https://example.test" } } }, null, 2) + "\n");
        t.live.forget("skills", "mcp");
        const demo = (await t.live.skills()).find((k) => k.name === "demo");
        assert.deepEqual([demo.removable, demo.gone], [false, true]);
        const m1 = (await t.live.mcp()).find((m) => m.name === "m1");
        assert.deepEqual([m1.removable, m1.gone], [false, true]);
    } finally {
        await t.done();
    }
});

test("a standalone or session-less dashboard can't plan or apply anything", async () => {
    const t = await cleanupSetup();
    try {
        const sa = createLive(() => null, { stateFile: t.stateFile, standalone: true, roots: t.roots });
        assert.equal(sa.canRemove(), false);
        await assert.rejects(sa.planCleanup("remove", [{ kind: "skill", id: skillRid(t.skill("demo")) }]), (e) => e.code === "no-session");
        assert.equal(existsSync(t.skill("demo")), true);
        assert.equal(t.live.canRemove(), true);
        assert.deepEqual(await sa.binSummary(), { count: 0, bytes: 0 });
    } finally {
        await t.done();
    }
});

test("removing a skill moves it to the bin, reloads the session and refreshes the list", async () => {
    const t = await cleanupSetup();
    try {
        assert.equal((await t.live.skills()).some((k) => k.name === "demo"), true);
        const res = await remove(t.live, [{ kind: "skill", id: skillRid(t.skill("demo")) }]);
        assert.deepEqual(res.failed, []);
        assert.equal(res.done.length, 1);
        assert.equal(existsSync(t.skill("demo")), false);
        assert.ok(t.st.log.includes("skills.reload:end"));
        assert.equal((await t.live.skills()).some((k) => k.name === "demo"), false, "the list is read again, not served from the cache");
        const sum = await t.live.binSummary();
        assert.equal(sum.count, 1);
        assert.ok(sum.bytes > 0);

        const bin = await t.live.bin();
        assert.equal(bin.canWrite, true);
        const back = await t.live.planCleanup("restore", [{ id: bin.items[0].id }]);
        const out = await t.live.applyCleanup(back.planId);
        assert.deepEqual(out.failed, []);
        assert.equal(existsSync(t.skill("demo")), true);
    } finally {
        await t.done();
    }
});

test("a reload that resets the session's switches doesn't undo the user's switched-off skills", async () => {
    const t = await cleanupSetup({ reloadResetsSkills: true });
    try {
        // "other" is switched off in this session; Copilot's reload switches everything back on
        assert.equal((await t.live.skills()).find((k) => k.name === "other").enabled, false);
        const res = await remove(t.live, [{ kind: "skill", id: skillRid(t.skill("demo")) }]);
        assert.deepEqual(res.failed, []);
        assert.ok(t.st.log.includes("skills.disable:other"), "the switch was put back");
        assert.equal((await t.live.skills()).find((k) => k.name === "other").enabled, false);
        assert.deepEqual(res.notes, []);
    } finally {
        await t.done();
    }
});

test("reload problems become notes: the files still moved", async () => {
    const t = await cleanupSetup({ reloadFail: true, instructionReloadFail: true });
    try {
        const res = await remove(t.live, [
            { kind: "skill", id: skillRid(t.skill("demo")) },
            { kind: "instruction", id: "user:claude" },
        ]);
        assert.deepEqual(res.failed, []);
        assert.equal(res.done.length, 2);
        assert.equal(existsSync(t.skill("demo")), false);
        assert.equal(res.notes.length, 2);
        assert.ok(res.notes.some((n) => /skills/i.test(n)));
        assert.ok(res.notes.some((n) => /instruction/i.test(n)));
    } finally {
        await t.done();
    }
});

test("a removed instruction file also drops its remembered switch", async () => {
    const t = await cleanupSetup();
    try {
        await t.live.setInstruction("user:claude", false);
        t.st.updates.length = 0;
        const res = await remove(t.live, [{ kind: "instruction", id: "user:claude" }]);
        assert.deepEqual(res.failed, []);
        assert.ok(t.st.log.includes("instructions.reload"));
        const saved = JSON.parse(await readFile(t.stateFile, "utf8"));
        assert.equal(saved.sessions["sess-1"], undefined, "nothing remembered for the removed file");
        assert.deepEqual(t.st.updates.at(-1), { disabledInstructionSources: [] }, "the session's exclusion list no longer names it");
        assert.equal((await t.live.instructionState()).some((i) => i.id === "user:claude"), false, "no ghost row");
    } finally {
        await t.done();
    }
});

test("if the switch list can't be updated the remembered switch stays, and a note says so", async () => {
    const t = await cleanupSetup();
    try {
        await t.live.setInstruction("user:claude", false);
        t.st.updateImpl = async () => ({ success: false });
        const res = await remove(t.live, [{ kind: "instruction", id: "user:claude" }]);
        assert.equal(res.done.length, 1);
        assert.ok(res.notes.some((n) => /switch/i.test(n)));
        const saved = JSON.parse(await readFile(t.stateFile, "utf8"));
        assert.deepEqual(saved.sessions["sess-1"].instructionsOff, ["user:claude"]);
    } finally {
        await t.done();
    }
});

test("removing an MCP server edits only the config and says running sessions keep it", async () => {
    const t = await cleanupSetup();
    try {
        const res = await remove(t.live, [{ kind: "mcp", id: "m1" }]);
        assert.deepEqual(res.failed, []);
        assert.ok(res.notes.some((n) => /restart/i.test(n)));
        assert.equal(t.st.log.some((l) => l.startsWith("mcp.")), false, "the connection is left alone");
        const conf = JSON.parse(await readFile(t.roots.mcpConfig, "utf8"));
        assert.deepEqual(Object.keys(conf.mcpServers), ["other"]);
        const listed = await t.live.mcp();
        assert.equal(listed.find((m) => m.name === "m1").gone, true, "still listed by the session, but marked as removed");

        const bin = await t.live.bin();
        const back = await t.live.planCleanup("restore", [{ id: bin.items[0].id }]);
        const out = await t.live.applyCleanup(back.planId);
        assert.deepEqual(out.failed, []);
        assert.deepEqual(JSON.parse(await readFile(t.roots.mcpConfig, "utf8")), JSON.parse(MCP_CONFIG), "the server is back with all of its settings");
    } finally {
        await t.done();
    }
});

test("a removal waits for a switch in progress and a switch waits for a removal", async () => {
    const t = await cleanupSetup({ reloadDelay: 80 });
    try {
        const apply = remove(t.live, [{ kind: "skill", id: skillRid(t.skill("demo")) }]);
        await delay(20);
        const flip = t.live.setSkill("other", true);
        await Promise.all([apply, flip]);
        const at = (l) => t.st.log.indexOf(l);
        assert.ok(at("skills.reload:end") >= 0 && at("skills.enable:other") > at("skills.reload:end"), t.st.log.join(", "));
    } finally {
        await t.done();
    }
});

test("nothing from a plan reaches the logs or the API payloads: no secrets, no absolute paths", async () => {
    const t = await cleanupSetup();
    try {
        const plan = await t.live.planCleanup("remove", [
            { kind: "skill", id: skillRid(t.skill("demo")) },
            { kind: "mcp", id: "m1" },
            { kind: "instruction", id: "user:claude" },
        ]);
        assert.equal(plan.items.every((i) => i.ok), true);
        const res = await t.live.applyCleanup(plan.planId);
        const bin = await t.live.bin();
        const payload = JSON.stringify([plan, res, bin, await t.live.binSummary()]);
        assert.equal(payload.includes(CANARY), false);
        assert.equal(payload.includes(t.dir), false, "no absolute path of the temporary home");
        assert.equal((await readdir(t.roots.bin)).length, 3);
    } finally {
        await t.done();
    }
});
