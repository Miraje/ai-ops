// Fixtures shared by the test files: a mock Copilot session, and a temporary home holding things that can be cleaned up.
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultRoots } from "../lib/removable.mjs";

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));
// Everything the dashboard may touch lives under one temporary folder, never in the real home.
export const rootsIn = (dir) => defaultRoots({ home: join(dir, "home"), copilotHome: join(dir, "home", ".copilot"), artifacts: join(dir, "artifacts") });

export function mockSession(over = {}) {
    const st = {
        updates: [],
        log: [],
        sourcesCalls: 0,
        reloadDelay: 0,
        reloadFail: false,
        reloadResetsSkills: false,
        instructionReloadFail: false,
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
                reload: async () => {
                    st.log.push("instructions.reload");
                    if (st.instructionReloadFail) throw new Error("reload boom");
                    st.sources = st.sources.filter((s) => !s.real || existsSync(s.sourcePath));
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
                reload: async () => {
                    st.log.push("skills.reload:start");
                    if (st.reloadDelay) await delay(st.reloadDelay);
                    if (st.reloadFail) throw new Error("reload boom");
                    st.toolsReady = false;
                    st.skills = st.skills.filter((k) => !k.real || existsSync(k.path));
                    if (st.reloadResetsSkills) for (const k of st.skills) k.enabled = true;
                    st.log.push("skills.reload:end");
                    return {};
                },
                enable: async ({ name }) => {
                    if (st.skillFail) throw new Error("boom");
                    st.log.push(`skills.enable:${name}`);
                    st.toolsReady = false;
                    if (!st.skillSilentFail) st.skills.find((k) => k.name === name).enabled = true;
                },
                disable: async ({ name }) => {
                    if (st.skillFail) throw new Error("boom");
                    st.log.push(`skills.disable:${name}`);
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

export const CANARY = "SECRET-CANARY-7731";
export const MCP_CONFIG = JSON.stringify({ mcpServers: { m1: { command: "node", args: ["a.js"], env: { TOKEN: CANARY } }, other: { url: "https://example.test" } } }, null, 2) + "\n";

export const skillPath = (roots, name) => join(roots.skillRoots[0], name, "SKILL.md");

/** What Copilot lists for the files written by `writeCleanupFiles`, plus things that must never be removable. Pass as `over` to `mockSession`. */
export const cleanupData = (roots, extra = {}) => ({
    skills: [
        { name: "demo", source: "personal-agents", enabled: true, description: "d", path: skillPath(roots, "demo"), real: true },
        { name: "other", source: "personal-agents", enabled: false, description: "d", path: skillPath(roots, "other"), real: true },
        { name: "built", source: "builtin", enabled: true, description: "d" },
    ],
    sources: [
        { id: "user:claude", label: "CLAUDE.md", sourcePath: join(roots.home, ".claude", "CLAUDE.md"), type: "home", location: "user", content: "x".repeat(35), real: true },
        { id: "repo:a", label: "A", sourcePath: "/x/a.md", type: "repo", location: "repository", content: "y" },
    ],
    mcpServers: [
        { name: "m1", enabled: true, source: "user", live: { status: "connected", toolsLoaded: 3 } },
        { name: "ws", enabled: true, source: "workspace" },
    ],
    ...extra,
});

/** Two personal skills, a personal instruction file and an MCP config with a secret in it, all inside the temporary home. */
export async function writeCleanupFiles(roots) {
    for (const name of ["demo", "other"]) {
        await mkdir(join(roots.skillRoots[0], name), { recursive: true });
        await writeFile(skillPath(roots, name), `---\nname: ${name}\n---\nbody of ${name}\n`);
    }
    await mkdir(join(roots.home, ".claude"), { recursive: true });
    await writeFile(join(roots.home, ".claude", "CLAUDE.md"), "# my rules\n");
    await mkdir(roots.copilotHome, { recursive: true });
    await writeFile(roots.mcpConfig, MCP_CONFIG);
}
