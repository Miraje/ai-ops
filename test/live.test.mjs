// Tests for the on/off switches in lib/live.mjs, run against a mock Copilot session. Run: node --test
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLive, ToggleError, validId } from "../lib/live.mjs";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function mockSession(over = {}) {
    const st = {
        updates: [],
        sourcesCalls: 0,
        updateImpl: async () => ({ success: true }),
        sources: [
            { id: "repo:a", label: "A", sourcePath: "/x/a.md", type: "repo", location: "repository", content: "x".repeat(350), applyTo: ["**/*.js"] },
            { id: "repo:b", label: "B", sourcePath: "/x/b.md", type: "repo", location: "repository", content: "y".repeat(70), defaultDisabled: true },
            { id: "repo:c", label: "C", sourcePath: "/x/c.md", type: "repo", location: "user", content: "z".repeat(35) },
        ],
        skills: [
            { name: "s1", source: "user", enabled: true, description: "d" },
            { name: "s2", source: "user", enabled: false, description: "d" },
        ],
        mcpServers: [
            { name: "m1", enabled: true, source: "user", live: { status: "connected", toolsLoaded: 3 } },
            { name: "m2", enabled: false, source: "user" },
        ],
        skillFail: false,
        skillSilentFail: false,
        mcpFail: false,
        toolsReady: false,
        initCalls: 0,
        initDelay: 0,
        initFail: false,
        initStaysEmpty: false,
        toolMeta: [
            { name: "bash", description: "run", input_schema: {} },
            { name: "m1-do", mcpServerName: "m1", mcpToolName: "do", description: "x", input_schema: {} },
        ],
        ...over,
    };
    // Like Copilot, a skill or MCP change leaves the tool list empty until it is rebuilt.
    const session = {
        sessionId: "sess-1",
        rpc: {
            instructions: {
                getSources: async () => {
                    st.sourcesCalls++;
                    if (st.sourcesDelay) await delay(st.sourcesDelay);
                    return { sources: st.sources };
                },
            },
            options: {
                update: async (p) => {
                    st.updates.push(p);
                    return st.updateImpl(p);
                },
            },
            skills: {
                list: async () => ({ skills: st.skills }),
                enable: async ({ name }) => {
                    if (st.skillFail) throw new Error("boom");
                    st.toolsReady = false;
                    if (!st.skillSilentFail) st.skills.find((k) => k.name === name).enabled = true;
                },
                disable: async ({ name }) => {
                    if (st.skillFail) throw new Error("boom");
                    st.toolsReady = false;
                    if (!st.skillSilentFail) st.skills.find((k) => k.name === name).enabled = false;
                },
            },
            mcp: {
                listConfigured: async () => ({ servers: st.mcpServers }),
                list: async () => ({ host: {} }),
                enable: async ({ serverName }) => {
                    if (st.mcpFail) throw new Error("mcp boom");
                    st.toolsReady = false;
                    st.mcpServers.find((m) => m.name === serverName).enabled = true;
                },
                disable: async ({ serverName }) => {
                    if (st.mcpFail) throw new Error("mcp boom");
                    st.toolsReady = false;
                    st.mcpServers.find((m) => m.name === serverName).enabled = false;
                },
            },
            tools: {
                getCurrentMetadata: async () => ({ tools: st.toolsReady ? st.toolMeta : [] }),
                initializeAndValidate: async () => {
                    st.initCalls++;
                    if (st.initDelay) await delay(st.initDelay);
                    if (st.initFail) throw new Error("init boom");
                    if (!st.initStaysEmpty) st.toolsReady = true;
                    return {};
                },
            },
        },
    };
    return { st, session };
}

async function setup(over) {
    const dir = await mkdtemp(join(tmpdir(), "aiops-test-"));
    const stateFile = join(dir, "toggles.json");
    const { st, session } = mockSession(over);
    const live = createLive(() => session, { stateFile });
    return { dir, stateFile, st, session, live, done: () => rm(dir, { recursive: true, force: true }) };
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
        const again = createLive(() => t.session, { stateFile: t.stateFile });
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
        const sa = createLive(() => null, { stateFile: join(dir, "t.json"), standalone: true });
        assert.equal(sa.canToggle(), false);
        await assert.rejects(sa.setSkill("s1", false), code("no-session"));
        await assert.rejects(sa.setMcp("m1", false), code("no-session"));
        await assert.rejects(sa.setInstruction("a", false), code("no-session"));
        assert.equal(await sa.restore(), false);
        const none = createLive(() => null, { stateFile: join(dir, "t.json") });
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
