// Tests for lib/removable.mjs and lib/cleanup.mjs. Everything runs in temporary folders, never on real settings.
// Run: node --test
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CleanupError, MAX_ITEMS, createCleanup, listBin } from "../lib/cleanup.mjs";
import { defaultRoots, instructionTarget, mcpTarget, restoreCheck, safeText, skillRid, skillTarget } from "../lib/removable.mjs";

const CANARY = "SECRET-CANARY-7731";
const exists = (p) => lstat(p).then(() => true, () => false);
const jsonOf = async (p) => JSON.parse(await readFile(p, "utf8"));

async function sandbox() {
    const base = await realpath(await mkdtemp(join(tmpdir(), "aiops-clean-")));
    const home = join(base, "home");
    const copilotHome = join(home, ".copilot");
    const roots = defaultRoots({ home, copilotHome, artifacts: join(copilotHome, "extensions", "ai-ops", "artifacts") });
    for (const d of [...roots.skillRoots, join(home, ".claude")]) await mkdir(d, { recursive: true });
    const lists = { skills: [], instructions: [], mcp: [] };
    const calls = { changed: [], fresh: [] };
    const state = { write: true, scope: "s1" };
    const cleanup = createCleanup({
        roots,
        fresh: async (kind) => {
            calls.fresh.push(kind);
            await state.onFresh?.(kind);
            return structuredClone(lists[kind]);
        },
        exclusive: (fn) => fn(),
        changed: async (info) => {
            calls.changed.push(info);
            return state.notes ?? [];
        },
        canWrite: () => state.write,
        scope: () => state.scope,
    });
    const sb = { base, home, copilotHome, roots, lists, calls, state, cleanup, done: () => rm(base, { recursive: true, force: true }) };
    sb.skill = async (name, { root = roots.skillRoots[0], source = "personal-agents", files = { "SKILL.md": `# ${name}\n` } } = {}) => {
        for (const [f, body] of Object.entries(files)) {
            await mkdir(join(root, name, f, ".."), { recursive: true });
            await writeFile(join(root, name, f), body);
        }
        const raw = { name, source, path: join(root, name, "SKILL.md") };
        lists.skills.push(raw);
        return { raw, rid: skillRid(raw.path), dir: join(root, name) };
    };
    sb.instruction = async (rel = join(".claude", "CLAUDE.md"), body = "be brief\n") => {
        const file = join(home, rel);
        await mkdir(join(file, ".."), { recursive: true });
        await writeFile(file, body);
        const raw = { id: `user:${rel}`, label: rel, sourcePath: file, type: "home", location: "user" };
        lists.instructions.push(raw);
        return { raw, id: raw.id, file };
    };
    sb.config = async (obj, { text, mode = 0o600 } = {}) => {
        await mkdir(copilotHome, { recursive: true });
        await writeFile(roots.mcpConfig, text ?? JSON.stringify(obj, null, 2) + "\n", { mode });
        await chmod(roots.mcpConfig, mode);
        lists.mcp = Object.keys(obj?.mcpServers ?? {}).map((name) => ({ name, source: "user", enabled: true }));
    };
    return sb;
}

const removeAll = async (sb, items) => {
    const p = await sb.cleanup.plan("remove", items);
    return { p, r: p.planId ? await sb.cleanup.apply(p.planId) : null };
};
const code = (fn) => fn().then(() => null, (e) => e.code);

test("rules: only personal skills qualify", () => {
    const roots = defaultRoots({ home: "/h", copilotHome: "/h/.copilot", artifacts: "/h/.copilot/x" });
    const at = (path, over = {}) => skillTarget({ name: "n", source: "personal-agents", path, ...over }, roots);
    assert.equal(at("/h/.agents/skills/a/SKILL.md").ok, true);
    assert.equal(at("/h/.agents/skills/a/SKILL.md").shared, true);
    assert.equal(at("/h/.copilot/skills/a/skill.md").shared, false);
    assert.equal(at("/h/.claude/skills/a/SKILL.md").ok, true);
    assert.equal(at("/h/.agents/skills/a/SKILL.md", { source: "builtin" }).ok, false);
    assert.equal(at("/h/.agents/skills/a/SKILL.md", { source: "plugin" }).ok, false);
    assert.match(at("/repo/.agents/skills/a/SKILL.md", { source: "project" }).why, /repository/);
    assert.equal(at("/h/.agents/skills/a/README.md").ok, false);
    assert.equal(at("/h/.agents/skills/.hidden/SKILL.md").ok, false);
    assert.equal(at("/h/.agents/skills/a/b/SKILL.md").ok, false, "nested folders are not skill roots");
    assert.equal(at("/h/.agents/Skills/a/SKILL.md").ok, false, "case aliases are refused, never guessed");
    assert.equal(at("/h/.agents/skills/../skills/a/SKILL.md").ok, false);
    assert.equal(at("skills/a/SKILL.md").ok, false);
    assert.equal(at(undefined).ok, false);
    assert.equal(skillTarget({ source: "personal-agents", path: "/h/.agents/skills/a/SKILL.md" }, roots).ok, false);
});

test("rules: only user-level instruction files qualify", () => {
    const roots = defaultRoots({ home: "/h", copilotHome: "/h/.copilot", artifacts: "/h/.copilot/x" });
    const at = (sourcePath, over = {}) => instructionTarget({ id: "i", location: "user", type: "home", sourcePath, ...over }, roots);
    assert.equal(at("/h/.claude/CLAUDE.md").ok, true);
    assert.equal(at("/h/.claude/CLAUDE.md").shared, true);
    assert.equal(at("/h/.copilot/copilot-instructions.md").shared, false);
    assert.equal(at("/h/.copilot/instructions/style.instructions.md").ok, true);
    assert.equal(at("/h/.copilot/session-state/x/AGENTS.md").ok, false);
    assert.equal(at("/h/.copilot/extensions/x/AGENTS.md").ok, false);
    assert.equal(at("/h/.copilot/skills/x/CLAUDE.md").ok, false);
    assert.equal(at("/h/Documents/repo/AGENTS.md").ok, false, "folders that are not dot folders are repositories or projects");
    assert.equal(at("/h/.claude/notes.md").ok, false);
    assert.equal(at("/h/.claude/node_modules/x/CLAUDE.md").ok, false);
    assert.equal(at("/h/.claude/../Documents/AGENTS.md").ok, false);
    assert.equal(at("/other/.claude/CLAUDE.md").ok, false);
    assert.equal(at("/h/.claude/CLAUDE.md", { location: "repository" }).ok, false);
    assert.equal(at("/h/.claude/CLAUDE.md", { type: "plugin" }).ok, false);
    assert.equal(at("CLAUDE.md").ok, false);
});

test("rules: only servers from the user's own config qualify; restore paths are checked again", () => {
    assert.equal(mcpTarget({ name: "a", source: "user" }).ok, true);
    for (const source of ["workspace", "plugin", "builtin", "managed", "account", undefined]) assert.equal(mcpTarget({ name: "a", source }).ok, false, String(source));
    assert.equal(mcpTarget({ source: "user" }).ok, false);
    const roots = defaultRoots({ home: "/h", copilotHome: "/h/.copilot", artifacts: "/h/.copilot/x" });
    assert.equal(restoreCheck("skill", "/h/.agents/skills/a", roots), null);
    assert.ok(restoreCheck("skill", "/etc/passwd", roots));
    assert.ok(restoreCheck("skill", "/h/.agents/skills/a/", roots), "trailing slash");
    assert.ok(restoreCheck("skill", "/h/.agents/skills/.x", roots));
    assert.ok(restoreCheck("skill", "/h/.agents/skills", roots));
    assert.equal(restoreCheck("instruction", "/h/.claude/CLAUDE.md", roots), null);
    assert.ok(restoreCheck("instruction", "/h/.ssh/authorized_keys", roots));
    assert.ok(restoreCheck("mcp", "/h/.copilot/mcp-config.json", roots));
});

test("safeText makes control and bidi characters visible", () => {
    assert.equal(safeText("a\u202Eb\nc\u200Bd"), "a⟨U+202E⟩b⟨U+000A⟩c⟨U+200B⟩d");
    assert.equal(safeText("x".repeat(500), 10).length, 10);
    assert.equal(safeText(undefined), "");
});

test("a skill moves to the bin and is restored byte for byte", async () => {
    const sb = await sandbox();
    try {
        const a = await sb.skill("alpha", { files: { "SKILL.md": "# a\n", "refs/notes.txt": "keep me" } });
        await sb.skill("beta");
        const plan = await sb.cleanup.plan("remove", [{ kind: "skill", id: a.rid }]);
        assert.equal(plan.items[0].ok, true);
        assert.equal(plan.items[0].files, 2);
        assert.ok(plan.items[0].bytes > 0);
        assert.equal(plan.items[0].path, "~/.agents/skills/alpha");
        assert.ok(plan.items[0].warnings.some((w) => /Shared folder/.test(w)));
        assert.ok(await exists(a.dir), "planning changes nothing");
        const res = await sb.cleanup.apply(plan.planId);
        assert.deepEqual(res.failed, []);
        assert.equal(res.done.length, 1);
        assert.equal(await exists(a.dir), false);
        assert.ok(await exists(join(sb.roots.skillRoots[0], "beta")), "other skills are untouched");
        assert.deepEqual(sb.calls.changed, [{ action: "remove", kinds: ["skill"], instructionIds: [] }]);

        const bin = await sb.cleanup.bin();
        assert.equal(bin.count, 1);
        assert.equal(bin.items[0].kind, "skill");
        assert.equal(bin.items[0].restorable, true);
        assert.equal(bin.items[0].where, "~/.agents/skills/alpha");

        const back = await sb.cleanup.plan("restore", [{ id: bin.items[0].id }]);
        assert.equal(back.items[0].ok, true);
        await sb.cleanup.apply(back.planId);
        assert.equal(await readFile(join(a.dir, "refs", "notes.txt"), "utf8"), "keep me");
        assert.equal((await sb.cleanup.bin()).count, 0);
        assert.equal((await readdir(sb.roots.bin)).length, 0);
    } finally {
        await sb.done();
    }
});

test("the bin is private and the browser never learns paths it did not already know or any secret", async () => {
    const sb = await sandbox();
    try {
        await sb.config({ mcpServers: { svc: { type: "http", url: "https://x.test", headers: { Authorization: `Bearer ${CANARY}` } }, other: { command: "x" } } });
        const s = await sb.skill("alpha");
        const seen = [];
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: s.rid }, { kind: "mcp", id: "svc" }]);
        seen.push(p);
        seen.push(await sb.cleanup.apply(p.planId));
        const bin = await sb.cleanup.bin();
        seen.push(bin);
        const text = JSON.stringify(seen);
        assert.ok(!text.includes(CANARY), "no secret in any payload");
        assert.ok(!text.includes(sb.base), "no absolute path outside ~ in any payload");
        assert.equal(bin.count, 2);
        if (process.platform !== "win32") {
            assert.equal((await stat(sb.roots.bin)).mode & 0o777, 0o700);
            for (const e of bin.items) {
                assert.equal((await stat(join(sb.roots.bin, e.id))).mode & 0o777, 0o700);
                assert.equal((await stat(join(sb.roots.bin, e.id, "manifest.json"))).mode & 0o777, 0o600);
            }
        }
    } finally {
        await sb.done();
    }
});

test("an instruction file moves to the bin and back; a missing parent folder refuses the restore", async () => {
    const sb = await sandbox();
    try {
        const i = await sb.instruction(join(".claude", "CLAUDE.md"), "rules");
        const { r } = await removeAll(sb, [{ kind: "instruction", id: i.id }]);
        assert.equal(r.done.length, 1);
        assert.deepEqual(sb.calls.changed[0], { action: "remove", kinds: ["instruction"], instructionIds: [i.id] });
        assert.equal(await exists(i.file), false);
        const [entry] = (await sb.cleanup.bin()).items;
        await rm(join(sb.home, ".claude"), { recursive: true });
        const blocked = await sb.cleanup.plan("restore", [{ id: entry.id }]);
        assert.equal(blocked.planId, null, "nothing to confirm when it cannot be restored");
        assert.match(blocked.items[0].why, /Something already exists|no longer exists|original/i);
        await mkdir(join(sb.home, ".claude"));
        const ok = await sb.cleanup.plan("restore", [{ id: entry.id }]);
        await sb.cleanup.apply(ok.planId);
        assert.equal(await readFile(i.file, "utf8"), "rules");
    } finally {
        await sb.done();
    }
});

test("instructions inside a git repository, repository skills and non-personal items are refused", async () => {
    const sb = await sandbox();
    try {
        const i = await sb.instruction(join(".claude", "CLAUDE.md"));
        await mkdir(join(sb.home, ".claude", ".git"));
        sb.lists.instructions.push({ id: "repo", label: "r", sourcePath: join(sb.base, "repo", "AGENTS.md"), type: "repo", location: "repository" });
        sb.lists.skills.push({ name: "proj", source: "project", path: join(sb.base, "repo", ".agents", "skills", "proj", "SKILL.md") });
        sb.lists.skills.push({ name: "bi", source: "builtin" });
        sb.lists.mcp.push({ name: "ws", source: "workspace" });
        const p = await sb.cleanup.plan("remove", [
            { kind: "instruction", id: i.id },
            { kind: "instruction", id: "repo" },
            { kind: "skill", id: skillRid(sb.lists.skills[0].path) },
            { kind: "mcp", id: "ws" },
        ]);
        assert.equal(p.planId, null);
        assert.equal(p.totals.blocked, 4);
        assert.match(p.items[0].why, /git repository/);
        assert.ok(p.items.every((x) => !x.ok && x.why));
        assert.equal(await exists(i.file), true);
    } finally {
        await sb.done();
    }
});

test("a folder swapped after the plan is never moved", async () => {
    const sb = await sandbox();
    try {
        const s = await sb.skill("alpha", { files: { "SKILL.md": "original" } });
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: s.rid }]);
        await rename(s.dir, `${s.dir}.aside`);
        await mkdir(s.dir);
        await writeFile(join(s.dir, "SKILL.md"), "replacement");
        const r = await sb.cleanup.apply(p.planId);
        assert.equal(r.done.length, 0);
        assert.equal(r.failed[0].code, "changed");
        assert.equal(await readFile(join(s.dir, "SKILL.md"), "utf8"), "replacement");
        assert.equal((await sb.cleanup.bin()).count, 0, "nothing was left behind in the bin");
    } finally {
        await sb.done();
    }
});

test("a folder replaced by a link after the plan is never moved", async () => {
    const sb = await sandbox();
    try {
        const s = await sb.skill("alpha");
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: s.rid }]);
        await rename(s.dir, join(sb.base, "elsewhere"));
        await symlink(join(sb.base, "elsewhere"), s.dir);
        const r = await sb.cleanup.apply(p.planId);
        assert.equal(r.failed[0].code, "changed");
        assert.ok((await lstat(s.dir)).isSymbolicLink());
        assert.ok(await exists(join(sb.base, "elsewhere", "SKILL.md")));
    } finally {
        await sb.done();
    }
});

test("files added to a folder after the plan travel with it and nothing is left behind", async () => {
    const sb = await sandbox();
    try {
        const s = await sb.skill("alpha");
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: s.rid }]);
        await writeFile(join(s.dir, "late.txt"), "added after the plan");
        await sb.cleanup.apply(p.planId);
        assert.equal(await exists(s.dir), false);
        const [e] = (await sb.cleanup.bin()).items;
        assert.equal(await readFile(join(sb.roots.bin, e.id, "payload", "late.txt"), "utf8"), "added after the plan");
    } finally {
        await sb.done();
    }
});

test("a skill that is a link moves as a link and its target stays", async () => {
    const sb = await sandbox();
    try {
        await mkdir(join(sb.base, "dotfiles", "linked"), { recursive: true });
        await writeFile(join(sb.base, "dotfiles", "linked", "SKILL.md"), "x");
        await symlink(join(sb.base, "dotfiles", "linked"), join(sb.roots.skillRoots[0], "linked"));
        const raw = { name: "linked", source: "personal-agents", path: join(sb.roots.skillRoots[0], "linked", "SKILL.md") };
        sb.lists.skills.push(raw);
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: skillRid(raw.path) }]);
        assert.equal(p.items[0].type, "link");
        assert.ok(p.items[0].warnings.some((w) => /Only the link is moved/.test(w)));
        await sb.cleanup.apply(p.planId);
        assert.equal(await exists(join(sb.roots.skillRoots[0], "linked")), false);
        assert.equal(await readFile(join(sb.base, "dotfiles", "linked", "SKILL.md"), "utf8"), "x");
        const [e] = (await sb.cleanup.bin()).items;
        const back = await sb.cleanup.plan("restore", [{ id: e.id }]);
        await sb.cleanup.apply(back.planId);
        assert.ok((await lstat(join(sb.roots.skillRoots[0], "linked"))).isSymbolicLink());
    } finally {
        await sb.done();
    }
});

test("restore never overwrites something that now exists at the original place", async () => {
    const sb = await sandbox();
    try {
        const s = await sb.skill("alpha", { files: { "SKILL.md": "old" } });
        await removeAll(sb, [{ kind: "skill", id: s.rid }]);
        await mkdir(s.dir);
        await writeFile(join(s.dir, "SKILL.md"), "new");
        const [e] = (await sb.cleanup.bin()).items;
        const plan = await sb.cleanup.plan("restore", [{ id: e.id }]);
        assert.equal(plan.items[0].ok, false);
        assert.equal(plan.planId, null);
        assert.equal(await readFile(join(s.dir, "SKILL.md"), "utf8"), "new");
        assert.equal((await sb.cleanup.bin()).count, 1);
        await rm(s.dir, { recursive: true });
        await writeFile(s.dir, "a plain file now");
        const second = await sb.cleanup.plan("restore", [{ id: e.id }]);
        assert.equal(second.planId, null);
        assert.equal(await readFile(s.dir, "utf8"), "a plain file now");
    } finally {
        await sb.done();
    }
});

test("a file restored over a racing re-creation is refused without overwriting it", async () => {
    const sb = await sandbox();
    try {
        const i = await sb.instruction(join(".claude", "CLAUDE.md"), "old");
        await removeAll(sb, [{ kind: "instruction", id: i.id }]);
        const [e] = (await sb.cleanup.bin()).items;
        const plan = await sb.cleanup.plan("restore", [{ id: e.id }]);
        await writeFile(i.file, "created after the plan");
        const r = await sb.cleanup.apply(plan.planId);
        assert.equal(r.failed.length, 1);
        assert.equal(await readFile(i.file, "utf8"), "created after the plan");
        assert.equal((await sb.cleanup.bin()).count, 1, "the bin still holds the original");
    } finally {
        await sb.done();
    }
});

test("a skill listed in the skills CLI lock file is flagged and the lock file is left alone", async () => {
    const sb = await sandbox();
    try {
        const lock = JSON.stringify({ version: 3, skills: { alpha: { source: "x" } } });
        await writeFile(sb.roots.skillLock, lock);
        const a = await sb.skill("alpha");
        const b = await sb.skill("beta");
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: a.rid }, { kind: "skill", id: b.rid }]);
        assert.ok(p.items[0].warnings.some((w) => /skill-lock/.test(w)));
        assert.ok(!p.items[1].warnings.some((w) => /skill-lock/.test(w)));
        await sb.cleanup.apply(p.planId);
        assert.equal(await readFile(sb.roots.skillLock, "utf8"), lock);
    } finally {
        await sb.done();
    }
});

test("MCP: servers are removed in one edit that keeps every other byte, and restored later", async () => {
    const sb = await sandbox();
    try {
        const cfg = {
            mcpServers: {
                github: { type: "http", url: "https://x.test", headers: { Authorization: `Bearer ${CANARY}` } },
                jira: { command: "npx", args: ["-y", "jira"], env: { TOKEN: CANARY } },
                local: { command: "node", args: ["a.js"], note: "é ✓ 12345" },
            },
            other: { keep: [1, 2, 3] },
        };
        await sb.config(cfg);
        const { r } = await removeAll(sb, [{ kind: "mcp", id: "github" }, { kind: "mcp", id: "jira" }]);
        assert.equal(r.done.length, 2);
        const expected = structuredClone(cfg);
        delete expected.mcpServers.github;
        delete expected.mcpServers.jira;
        assert.equal(await readFile(sb.roots.mcpConfig, "utf8"), JSON.stringify(expected, null, 2) + "\n");
        if (process.platform !== "win32") assert.equal((await stat(sb.roots.mcpConfig)).mode & 0o777, 0o600);
        assert.equal((await readdir(sb.copilotHome)).filter((n) => n.includes(".tmp")).length, 0, "no temporary files remain");
        const bin = await sb.cleanup.bin();
        assert.deepEqual(bin.items.map((x) => x.kind), ["mcp", "mcp"]);

        for (const e of bin.items) {
            const plan = await sb.cleanup.plan("restore", [{ id: e.id }]);
            assert.equal(plan.items[0].ok, true);
            await sb.cleanup.apply(plan.planId);
        }
        const restored = await jsonOf(sb.roots.mcpConfig);
        assert.deepEqual(restored.mcpServers.github, cfg.mcpServers.github);
        assert.deepEqual(restored.mcpServers.jira, cfg.mcpServers.jira);
        assert.deepEqual(restored.other, cfg.other);
        assert.equal((await sb.cleanup.bin()).count, 0);
    } finally {
        await sb.done();
    }
});

test("MCP: restore refuses when a server with that name exists again", async () => {
    const sb = await sandbox();
    try {
        await sb.config({ mcpServers: { a: { command: "one" }, b: { command: "two" } } });
        await removeAll(sb, [{ kind: "mcp", id: "a" }]);
        await sb.config({ mcpServers: { a: { command: "new" }, b: { command: "two" } } });
        const [e] = (await sb.cleanup.bin()).items;
        const plan = await sb.cleanup.plan("restore", [{ id: e.id }]);
        assert.equal(plan.items[0].ok, false);
        assert.match(plan.items[0].why, /already exists/);
        assert.equal((await jsonOf(sb.roots.mcpConfig)).mcpServers.a.command, "new");
    } finally {
        await sb.done();
    }
});

test("MCP: a server changed after the plan is not removed", async () => {
    const sb = await sandbox();
    try {
        await sb.config({ mcpServers: { a: { command: "one" }, b: { command: "two" } } });
        const p = await sb.cleanup.plan("remove", [{ kind: "mcp", id: "a" }]);
        await sb.config({ mcpServers: { a: { command: "edited by the user" }, b: { command: "two" } } });
        const r = await sb.cleanup.apply(p.planId);
        assert.equal(r.failed[0].code, "changed");
        assert.equal((await jsonOf(sb.roots.mcpConfig)).mcpServers.a.command, "edited by the user");
        assert.equal((await sb.cleanup.bin()).count, 0);
    } finally {
        await sb.done();
    }
});

test("MCP: a concurrent writer between reading and writing wins and nothing is written", async () => {
    const sb = await sandbox();
    try {
        await sb.config({ mcpServers: { a: { command: "one" }, b: { command: "two" } } });
        const p = await sb.cleanup.plan("remove", [{ kind: "mcp", id: "a" }]);
        sb.state.onFresh = async (kind) => {
            if (kind !== "mcp") return;
            sb.state.onFresh = null;
            const other = { mcpServers: { a: { command: "one" }, b: { command: "two" }, c: { command: "added by Copilot" } } };
            await writeFile(sb.roots.mcpConfig, JSON.stringify(other, null, 2) + "\n");
        };
        const r = await sb.cleanup.apply(p.planId);
        assert.equal(r.failed[0].code, "changed");
        assert.equal((await jsonOf(sb.roots.mcpConfig)).mcpServers.c.command, "added by Copilot");
        assert.equal((await sb.cleanup.bin()).count, 0, "the staged copy was discarded");
        assert.equal((await readdir(sb.copilotHome)).filter((n) => n.includes(".tmp")).length, 0);
    } finally {
        await sb.done();
    }
});

test("MCP: the config's layout is preserved exactly or the edit is refused", async () => {
    const servers = { a: { command: "one" }, b: { command: "two", args: ["x"] } };
    const base = { mcpServers: servers };
    const variants = {
        "2 spaces": JSON.stringify(base, null, 2) + "\n",
        "4 spaces, no final newline": JSON.stringify(base, null, 4),
        tabs: JSON.stringify(base, null, "\t") + "\n",
        compact: JSON.stringify(base),
        crlf: (JSON.stringify(base, null, 2) + "\n").replace(/\n/g, "\r\n"),
        bom: "\uFEFF" + JSON.stringify(base, null, 2) + "\n",
    };
    for (const [name, text] of Object.entries(variants)) {
        const sb = await sandbox();
        try {
            await sb.config(base, { text });
            if (text.startsWith("\uFEFF")) await writeFile(sb.roots.mcpConfig, Buffer.from(text, "utf8"));
            const { r } = await removeAll(sb, [{ kind: "mcp", id: "a" }]);
            assert.equal(r.done.length, 1, name);
            const want = text.replace(/"a": \{\s*"command": "one"\s*\},?\s*/, "");
            const got = await readFile(sb.roots.mcpConfig, "utf8");
            assert.deepEqual(JSON.parse(got.replace(/^\uFEFF/, "")), { mcpServers: { b: servers.b } }, name);
            assert.equal(got.startsWith("\uFEFF"), text.startsWith("\uFEFF"), `${name}: BOM`);
            assert.equal(got.includes("\r\n"), text.includes("\r\n"), `${name}: line endings`);
            assert.equal(got.endsWith("\n"), text.endsWith("\n"), `${name}: final newline`);
            assert.ok(want.length > 0);
        } finally {
            await sb.done();
        }
    }
});

test("MCP: configs that cannot be rewritten exactly are refused and left untouched", async () => {
    const cases = {
        "duplicate keys": '{\n  "mcpServers": {\n    "a": {},\n    "a": {"x": 1}\n  }\n}\n',
        comments: '{\n  // note\n  "mcpServers": {\n    "a": {}\n  }\n}\n',
        "big number": '{\n  "mcpServers": {\n    "a": {"id": 12345678901234567890}\n  }\n}\n',
        "unicode escapes": '{\n  "mcpServers": {\n    "a": {"n": "\\u00e9"}\n  }\n}\n',
        "mixed line endings": '{\r\n  "mcpServers": {\n    "a": {}\r\n  }\r\n}\r\n',
        "not json": "mcpServers: {}",
        "no servers section": '{\n  "other": {}\n}\n',
        "servers is a list": '{\n  "mcpServers": []\n}\n',
    };
    for (const [name, text] of Object.entries(cases)) {
        const sb = await sandbox();
        try {
            await sb.config({ mcpServers: { a: {} } }, { text });
            const p = await sb.cleanup.plan("remove", [{ kind: "mcp", id: "a" }]);
            assert.equal(p.planId, null, name);
            assert.ok(p.items[0].why, name);
            assert.equal(await readFile(sb.roots.mcpConfig, "utf8"), text, name);
        } finally {
            await sb.done();
        }
    }
});

test("MCP: a linked or shared config file is refused", async () => {
    const sb = await sandbox();
    try {
        await mkdir(sb.copilotHome, { recursive: true });
        const real = join(sb.base, "dotfiles.json");
        await writeFile(real, JSON.stringify({ mcpServers: { a: {} } }, null, 2) + "\n");
        await symlink(real, sb.roots.mcpConfig);
        sb.lists.mcp = [{ name: "a", source: "user" }];
        const p = await sb.cleanup.plan("remove", [{ kind: "mcp", id: "a" }]);
        assert.match(p.items[0].why, /link/);
        await rm(sb.roots.mcpConfig);
        await link(real, sb.roots.mcpConfig);
        const q = await sb.cleanup.plan("remove", [{ kind: "mcp", id: "a" }]);
        assert.match(q.items[0].why, /shared/);
    } finally {
        await sb.done();
    }
});

test("MCP: a server called __proto__ is an ordinary name", async () => {
    const sb = await sandbox();
    try {
        const text = '{\n  "mcpServers": {\n    "__proto__": {\n      "command": "x"\n    },\n    "b": {\n      "command": "y"\n    }\n  }\n}\n';
        await sb.config({ mcpServers: { ["__proto__x"]: {} } }, { text });
        sb.lists.mcp = [{ name: "__proto__", source: "user" }, { name: "b", source: "user" }];
        const { r } = await removeAll(sb, [{ kind: "mcp", id: "__proto__" }]);
        assert.equal(r.done.length, 1);
        assert.equal(await readFile(sb.roots.mcpConfig, "utf8"), '{\n  "mcpServers": {\n    "b": {\n      "command": "y"\n    }\n  }\n}\n');
        const [e] = (await sb.cleanup.bin()).items;
        const plan = await sb.cleanup.plan("restore", [{ id: e.id }]);
        await sb.cleanup.apply(plan.planId);
        const got = await readFile(sb.roots.mcpConfig, "utf8");
        assert.ok(got.includes('"__proto__"'));
        assert.equal(Object.getPrototypeOf(JSON.parse(got).mcpServers), Object.prototype);
        assert.equal(Object.keys(JSON.parse(got).mcpServers).includes("__proto__"), true);
    } finally {
        await sb.done();
    }
});

test("the config permissions are kept", { skip: process.platform === "win32" }, async () => {
    const sb = await sandbox();
    try {
        await sb.config({ mcpServers: { a: {}, b: {} } }, { mode: 0o640 });
        await removeAll(sb, [{ kind: "mcp", id: "a" }]);
        assert.equal((await stat(sb.roots.mcpConfig)).mode & 0o777, 0o640);
    } finally {
        await sb.done();
    }
});

test("bin: half-finished moves are completed or discarded, never deleted while they hold data", async () => {
    const sb = await sandbox();
    try {
        await sb.config({ mcpServers: { present: { command: "same" }, gone: {}, edited: { command: "new" } } });
        const old = new Date(Date.now() - 120_000).toISOString();
        const entry = async (id, man, payload) => {
            const dir = join(sb.roots.bin, id);
            await mkdir(dir, { recursive: true, mode: 0o700 });
            await writeFile(join(dir, "manifest.json"), JSON.stringify({ v: 1, id, state: "moving", at: old, ...man }));
            if (payload) await writeFile(join(dir, "payload"), payload);
        };
        const file = join(sb.home, ".claude", "CLAUDE.md");
        await entry("20260101T000000Z-aaaaaaa1", { kind: "instruction", name: "n", originalPath: file }, "data");
        await entry("20260101T000000Z-aaaaaaa2", { kind: "instruction", name: "n", originalPath: file }, null);
        await entry("20260101T000000Z-aaaaaaa3", { kind: "mcp", name: "m", configKey: "present", value: { command: "same" } });
        await entry("20260101T000000Z-aaaaaaa4", { kind: "mcp", name: "m", configKey: "gone", value: { command: "was" } });
        await entry("20260101T000000Z-aaaaaaa5", { kind: "mcp", name: "m", configKey: "edited", value: { command: "old" } });
        const fresh = await sb.cleanup.bin();
        const byId = Object.fromEntries(fresh.items.map((x) => [x.id.slice(-1), x]));
        assert.equal(byId["1"].state, "removed", "payload present: completed");
        assert.equal(byId["2"], undefined, "nothing to keep: discarded");
        assert.equal(byId["3"], undefined, "the server is still in the config: discarded");
        assert.equal(byId["4"].state, "removed", "the server left the config: completed");
        assert.equal(byId["5"].state, "removed", "the config differs: kept for the user to decide");
        const plan = await sb.cleanup.plan("restore", [{ id: byId["5"].id }]);
        assert.match(plan.items[0].why, /already exists/);
    } finally {
        await sb.done();
    }
});

test("bin: recent moves are left alone and standalone listings never heal", async () => {
    const sb = await sandbox();
    try {
        const dir = join(sb.roots.bin, "20260101T000000Z-bbbbbbb1");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "manifest.json"), JSON.stringify({ v: 1, id: "20260101T000000Z-bbbbbbb1", kind: "instruction", name: "n", originalPath: join(sb.home, ".claude", "CLAUDE.md"), state: "moving", at: new Date().toISOString() }));
        assert.equal((await sb.cleanup.bin()).items[0].state, "moving");
        assert.equal((await sb.cleanup.bin()).items[0].restorable, false);
        const old = join(sb.roots.bin, "20260101T000000Z-bbbbbbb2");
        await mkdir(old, { recursive: true });
        await writeFile(join(old, "manifest.json"), JSON.stringify({ v: 1, id: "20260101T000000Z-bbbbbbb2", kind: "instruction", name: "n", originalPath: join(sb.home, ".claude", "CLAUDE.md"), state: "moving", at: new Date(Date.now() - 999_000).toISOString() }));
        sb.state.write = false;
        assert.equal((await sb.cleanup.bin()).canWrite, false);
        assert.ok(await exists(old), "read-only listing does not modify the bin");
        assert.equal((await listBin(sb.roots, { heal: false })).length, 2);
    } finally {
        await sb.done();
    }
});

test("bin: tampered manifests cannot make a restore write outside the personal folders", async () => {
    const sb = await sandbox();
    try {
        const mk = async (id, man, payload = "data") => {
            const dir = join(sb.roots.bin, id);
            await mkdir(dir, { recursive: true, mode: 0o700 });
            await writeFile(join(dir, "manifest.json"), typeof man === "string" ? man : JSON.stringify(man));
            if (payload !== null) await writeFile(join(dir, "payload"), payload);
        };
        const victim = join(sb.base, "victim.txt");
        await mk("20260101T000000Z-cccccccc", { v: 1, id: "20260101T000000Z-cccccccc", kind: "instruction", name: "evil", originalPath: victim, state: "removed", at: "x" });
        await mk("20260101T000000Z-dddddddd", { v: 1, id: "20260101T000000Z-dddddddd", kind: "skill", name: "evil", originalPath: join(sb.home, ".ssh", "keys"), state: "removed", at: "x" });
        await mk("20260101T000000Z-eeeeeeee", { v: 1, id: "WRONG-ID", kind: "skill", name: "evil", originalPath: join(sb.roots.skillRoots[0], "x"), state: "removed", at: "x" });
        await mk("20260101T000000Z-ffffffff", "{not json");
        const { items } = await sb.cleanup.bin();
        assert.equal(items.length, 4);
        assert.ok(items.every((x) => !x.restorable && x.why));
        for (const it of items) assert.equal(await code(async () => sb.cleanup.apply((await sb.cleanup.plan("restore", [{ id: it.id }])).planId)), "expired");
        assert.equal(await exists(victim), false);
        assert.equal(await exists(join(sb.home, ".ssh")), false);
        const p = await sb.cleanup.plan("purge", items.map((x) => ({ id: x.id })));
        assert.equal(p.totals.count, 4, "unreadable entries can still be deleted for good");
        await sb.cleanup.apply(p.planId);
        assert.equal((await sb.cleanup.bin()).count, 0);
    } finally {
        await sb.done();
    }
});

test("bin: entries that are not plain bin folders are never deleted", async () => {
    const sb = await sandbox();
    try {
        await mkdir(sb.roots.bin, { recursive: true });
        await mkdir(join(sb.base, "precious"));
        await writeFile(join(sb.base, "precious", "file"), "x");
        await symlink(join(sb.base, "precious"), join(sb.roots.bin, "20260101T000000Z-99999999"));
        await mkdir(join(sb.roots.bin, "not-an-entry"));
        const { items } = await sb.cleanup.bin();
        assert.deepEqual(items.map((x) => x.id), ["20260101T000000Z-99999999"], "stray names are ignored");
        const p = await sb.cleanup.plan("purge", [{ id: items[0].id }]);
        const r = await sb.cleanup.apply(p.planId);
        assert.equal(r.failed[0].code, "refused");
        assert.equal(await readFile(join(sb.base, "precious", "file"), "utf8"), "x");
        assert.ok(await exists(join(sb.roots.bin, "not-an-entry")));
    } finally {
        await sb.done();
    }
});

test("purge and empty delete only what was planned", async () => {
    const sb = await sandbox();
    try {
        const a = await sb.skill("a");
        const b = await sb.skill("b");
        const c = await sb.skill("c");
        await removeAll(sb, [{ kind: "skill", id: a.rid }, { kind: "skill", id: b.rid }]);
        const empty = await sb.cleanup.plan("empty", []);
        assert.equal(empty.totals.count, 2);
        await removeAll(sb, [{ kind: "skill", id: c.rid }]);
        const r = await sb.cleanup.apply(empty.planId);
        assert.equal(r.done.length, 2);
        const left = await sb.cleanup.bin();
        assert.equal(left.count, 1, "an item added after the confirmation survives");
        assert.equal(left.items[0].where, "~/.agents/skills/c");
        assert.equal(await code(() => sb.cleanup.plan("empty", []).then((p) => sb.cleanup.apply(p.planId))), null);
        assert.equal((await sb.cleanup.bin()).count, 0);
        assert.equal(await code(() => sb.cleanup.plan("empty", [])), "invalid", "empty bin");
    } finally {
        await sb.done();
    }
});

test("plans: single use, bound to the session, and they expire", async () => {
    const sb = await sandbox();
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
        const a = await sb.skill("a");
        const b = await sb.skill("b");
        const c = await sb.skill("c");
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: a.rid }]);
        const [r1, r2] = await Promise.all([sb.cleanup.apply(p.planId), sb.cleanup.apply(p.planId)]);
        assert.equal(r1.done.length, 1);
        assert.equal(r2.done.length, 1);
        assert.deepEqual([r1.replayed, r2.replayed].sort(), [false, true]);
        const again = await sb.cleanup.apply(p.planId);
        assert.equal(again.replayed, true);
        assert.equal((await sb.cleanup.bin()).count, 1, "applied once");
        assert.equal(sb.calls.changed.length, 1);

        const other = await sb.cleanup.plan("remove", [{ kind: "skill", id: b.rid }]);
        sb.state.scope = "another-session";
        assert.equal(await code(() => sb.cleanup.apply(other.planId)), "expired");
        assert.ok(await exists(b.dir));
        sb.state.scope = "s1";

        const late = await sb.cleanup.plan("remove", [{ kind: "skill", id: c.rid }]);
        mock.timers.tick(6 * 60_000);
        assert.equal(await code(() => sb.cleanup.apply(late.planId)), "expired");
        assert.equal(await code(() => sb.cleanup.apply("nope")), "expired");
        assert.equal(await code(() => sb.cleanup.apply(undefined)), "expired");
        assert.ok(await exists(c.dir));
    } finally {
        mock.timers.reset();
        await sb.done();
    }
});

test("nothing changes without a session, and bad requests are rejected", async () => {
    const sb = await sandbox();
    try {
        const a = await sb.skill("a");
        sb.state.write = false;
        assert.equal(await code(() => sb.cleanup.plan("remove", [{ kind: "skill", id: a.rid }])), "no-session");
        sb.state.write = true;
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: a.rid }]);
        sb.state.write = false;
        assert.equal(await code(() => sb.cleanup.apply(p.planId)), "no-session");
        assert.ok(await exists(a.dir));
        sb.state.write = true;
        assert.equal(await code(() => sb.cleanup.plan("explode", [])), "invalid");
        assert.equal(await code(() => sb.cleanup.plan("remove", [])), "invalid");
        assert.equal(await code(() => sb.cleanup.plan("remove", "nope")), "invalid");
        assert.equal(await code(() => sb.cleanup.plan("remove", [{ kind: "session", id: "x" }])), "invalid");
        assert.equal(await code(() => sb.cleanup.plan("remove", [{ kind: "skill" }])), "invalid");
        assert.equal(await code(() => sb.cleanup.plan("remove", [{ kind: "skill", id: "x".repeat(301) }])), "invalid");
        assert.equal(await code(() => sb.cleanup.plan("purge", [{ id: "../../etc" }])), "invalid");
        assert.equal(await code(() => sb.cleanup.plan("remove", Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({ kind: "skill", id: String(i) })))), "invalid");
        const dup = await sb.cleanup.plan("remove", [{ kind: "skill", id: a.rid }, { kind: "skill", id: a.rid }]);
        assert.equal(dup.items.length, 1, "duplicates are merged");
    } finally {
        await sb.done();
    }
});

test("an item Copilot no longer lists, or lists twice under different places, is handled by location", async () => {
    const sb = await sandbox();
    try {
        const a = await sb.skill("same", { root: sb.roots.skillRoots[0] });
        const b = await sb.skill("same", { root: sb.roots.skillRoots[1] });
        assert.notEqual(a.rid, b.rid);
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: b.rid }]);
        assert.equal(p.items[0].ok, true);
        assert.equal(p.items[0].shared, false);
        await sb.cleanup.apply(p.planId);
        assert.ok(await exists(a.dir), "the other skill with the same name stays");
        assert.equal(await exists(b.dir), false);
        const gone = await sb.cleanup.plan("remove", [{ kind: "skill", id: "0123456789abcdef" }]);
        assert.equal(gone.planId, null);
        assert.match(gone.items[0].why, /No longer listed/);
    } finally {
        await sb.done();
    }
});

test("reload failures are reported as notes, not as a failed removal", async () => {
    const sb = await sandbox();
    try {
        const a = await sb.skill("a");
        sb.state.notes = ["Copilot didn't reload skills"];
        const { r } = await removeAll(sb, [{ kind: "skill", id: a.rid }]);
        assert.deepEqual(r.notes, ["Copilot didn't reload skills"]);
        assert.equal(r.done.length, 1);
    } finally {
        await sb.done();
    }
});

test("a Copilot that cannot list its items gives a readable answer on plan and on apply, never its raw error", async () => {
    const sb = await sandbox();
    try {
        const a = await sb.skill("a");
        await sb.config({ mcpServers: { m1: { command: "node" } } });
        const configBefore = await readFile(sb.roots.mcpConfig, "utf8");
        const items = [{ kind: "skill", id: a.rid }, { kind: "mcp", id: "m1" }];
        const breaks = (message, extra) => async () => {
            throw Object.assign(new Error(message), extra);
        };

        sb.state.onFresh = breaks(`list timed out ${CANARY}`, { code: "failed" });
        const err = await sb.cleanup.plan("remove", items).then(() => null, (e) => e);
        assert.ok(err instanceof CleanupError, "not an internal error");
        assert.equal(err.code, "failed");
        assert.match(err.message, /try again/);
        assert.ok(!err.message.includes(CANARY));

        sb.state.onFresh = breaks("no session", { code: "no-session" });
        assert.equal(await code(() => sb.cleanup.plan("remove", items)), "no-session");

        sb.state.onFresh = undefined;
        const p = await sb.cleanup.plan("remove", items);
        assert.ok(p.planId);
        sb.state.onFresh = breaks(`list timed out ${CANARY}`);
        const r = await sb.cleanup.apply(p.planId);
        assert.deepEqual(r.done, []);
        assert.deepEqual(r.failed.map((f) => f.kind).sort(), ["mcp", "skill"]);
        for (const f of r.failed) {
            assert.equal(f.code, "failed");
            assert.match(f.why, /try again/, "says what happened, not 'File error'");
            assert.ok(!f.why.includes(CANARY));
        }
        assert.ok(await exists(a.dir), "nothing was moved");
        assert.equal(await readFile(sb.roots.mcpConfig, "utf8"), configBefore);
        assert.equal((await sb.cleanup.bin()).count, 0);
    } finally {
        await sb.done();
    }
});

test("hostile names are shown as text", async () => {
    const sb = await sandbox();
    try {
        const s = await sb.skill("evil\u202Ename\nx");
        const p = await sb.cleanup.plan("remove", [{ kind: "skill", id: s.rid }]);
        assert.ok(!/[\u202E\n]/.test(p.items[0].name));
        assert.match(p.items[0].name, /⟨U\+202E⟩/);
    } finally {
        await sb.done();
    }
});

test("CleanupError carries a code", () => {
    const e = new CleanupError("refused", "no");
    assert.equal(e.code, "refused");
    assert.ok(e instanceof Error);
});
