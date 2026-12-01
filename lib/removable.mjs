// What the dashboard may move to its bin. Pure rules with no file access, so they are easy to test.
// Only personal skills, user-level instruction files and servers in the user's own MCP config qualify.
// Anything a repository, plugin, organization or Copilot itself provides is left alone.
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path";

export const KINDS = ["skill", "mcp", "instruction"];

export function defaultRoots({ home, copilotHome, artifacts }) {
    return {
        home,
        copilotHome,
        skillRoots: [join(home, ".agents", "skills"), join(copilotHome, "skills"), join(home, ".claude", "skills")],
        mcpConfig: join(copilotHome, "mcp-config.json"),
        skillLock: join(home, ".agents", ".skill-lock.json"),
        bin: join(artifacts, "removed"),
    };
}

export function tilde(p, home) {
    if (typeof p !== "string") return "";
    if (p === home) return "~";
    return p.startsWith(home + sep) ? "~" + p.slice(home.length) : p;
}

// Control, bidi, zero-width and lone-surrogate characters could disguise a path or name in the UI.
const UNSAFE =
    /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export function safeText(s, max = 200) {
    const t = String(s ?? "").replace(UNSAFE, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`);
    return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// Skills are picked by a hash of their location, so two skills with the same name stay distinguishable.
export const skillRid = (path) => createHash("sha256").update(String(path)).digest("hex").slice(0, 16);

const under = (p, base) => {
    if (typeof p !== "string" || typeof base !== "string" || !base) return null;
    const prefix = base.endsWith(sep) ? base : base + sep;
    return p.startsWith(prefix) && p.length > prefix.length ? p.slice(prefix.length) : null;
};
const cleanPath = (p) => typeof p === "string" && isAbsolute(p) && p === normalize(p) && !p.endsWith(sep);
const no = (why) => ({ ok: false, why });

const MANAGED = {
    builtin: "Built into Copilot",
    plugin: "Installed by a plugin — remove the plugin instead",
    mcp: "Provided by an MCP server",
    sdk: "Provided by an extension",
};
const IN_REPO = "Part of a repository — remove it there";

export function skillTarget(skill, roots) {
    if (typeof skill?.name !== "string" || !skill.name) return no("Skill has no name");
    if (MANAGED[skill.source]) return no(MANAGED[skill.source]);
    const file = skill.path;
    if (!cleanPath(file) || basename(file).toLowerCase() !== "skill.md") return no(skill.source === "project" ? IN_REPO : "Location unknown");
    const dir = dirname(file);
    const root = dirname(dir);
    const dirName = basename(dir);
    if (!roots.skillRoots.includes(root) || dirName.startsWith(".")) {
        return no(skill.source === "project" ? IN_REPO : "Not in a personal skills folder");
    }
    return { ok: true, dir, dirName, root, shared: root !== join(roots.copilotHome, "skills") };
}

const INSTRUCTION_FILE = /^(copilot-instructions\.md|agents\.md|claude\.md|gemini\.md|.+\.instructions\.md)$/i;
// Copilot's own folders hold data it manages; only files the user wrote elsewhere under ~/.copilot qualify.
const COPILOT_INTERNAL = new Set(["session-state", "extensions", "installed-plugins", "plugin-data", "library", "skills", "agents"]);

// Returns null when the path may be removed or restored, otherwise the reason it may not.
export function instructionPath(p, roots) {
    if (!cleanPath(p)) return "Location unknown";
    const rel = under(p, roots.home);
    if (rel === null) return "Not in your home folder";
    const parts = rel.split(sep);
    if (!parts[0].startsWith(".")) return "Not in a personal settings folder";
    if (!INSTRUCTION_FILE.test(parts[parts.length - 1])) return "Not an instruction file";
    if (parts.some((x) => ["node_modules", ".git"].includes(x.toLowerCase()))) return "Not a personal instruction file";
    const inCopilot = under(p, roots.copilotHome);
    if (inCopilot !== null && COPILOT_INTERNAL.has(inCopilot.split(sep)[0].toLowerCase())) return "Managed by Copilot";
    return null;
}

export function instructionTarget(src, roots) {
    if (src?.type === "plugin" || src?.location === "plugin") return no(MANAGED.plugin);
    if (src?.location !== "user") return no("Part of a repository or project — remove it there");
    const why = instructionPath(src.sourcePath, roots);
    if (why) return no(why);
    return { ok: true, file: src.sourcePath, baseName: basename(src.sourcePath), shared: under(src.sourcePath, roots.copilotHome) === null };
}

const MCP_WHY = {
    workspace: "Defined by a workspace config — remove it there",
    plugin: MANAGED.plugin,
    builtin: MANAGED.builtin,
    managed: "Managed by your organization",
    account: "Provided by your account",
};

export function mcpTarget(server) {
    if (typeof server?.name !== "string" || !server.name) return no("Server has no name");
    if (server.source !== "user") return no(MCP_WHY[server.source] ?? "Not in your personal MCP config");
    return { ok: true, key: server.name };
}

// Items in the bin hold a path written to disk, so it is checked again with the same rules before restoring.
export function restoreCheck(kind, original, roots) {
    if (kind === "skill") {
        if (!cleanPath(original)) return "Original location is invalid";
        const name = basename(original);
        if (!roots.skillRoots.includes(dirname(original)) || !name || name.startsWith(".")) return "Original location is not a personal skills folder";
        return null;
    }
    if (kind === "instruction") return instructionPath(original, roots);
    return "Unsupported item";
}
