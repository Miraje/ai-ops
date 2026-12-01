# ai-ops

A personal dashboard for the GitHub Copilot app. One place to see every agent session and its
status, plus an analysis of context and tool usage so you can spot waste, switches to turn off
the skills, MCP servers and instruction files a session does not need, and a safe way to remove the
ones you never use (they wait in a bin until you delete them for good).

## Install

Clone it into your user extensions folder. The folder name must be `ai-ops`:

```sh
git clone https://github.com/Miraje/ai-ops ~/.copilot/extensions/ai-ops
```

Then reload extensions (ask Copilot to run `extensions_reload`) or start a new session. To update, run
`git pull` in that folder and reload again. If your Copilot data lives elsewhere, set `COPILOT_HOME`.

Needs the GitHub Copilot app for the panel, and Node.js 22.13 or newer for the command-line launcher.
Tested on macOS only; Windows is not supported (a bash launcher, and `ps` for process details).

## Open it

Ask Copilot: **"open the ai-ops dashboard"**. Canvas id `ai-ops`; the optional `tab` input is
`agents` or `context`. The panel updates itself while it is visible.

## Open it outside the Copilot app (browser, IntelliJ)

The same dashboard also runs as a small local server, so it works in any browser tab and next to an
IDE. The Agents tab needs nothing else, and IntelliJ sessions are listed there already.

```sh
~/.copilot/extensions/ai-ops/ai-ops          # start if needed and open it in your browser
~/.copilot/extensions/ai-ops/ai-ops status   # summary in the terminal; add -w to refresh every 3 s
```

For a short name, add `alias ai-ops=~/.copilot/extensions/ai-ops/ai-ops` to your shell profile.

| Command | What it does |
| --- | --- |
| `open` (default) | Start the dashboard if needed, then open it in your browser |
| `start` / `stop` / `restart` | Run it in the background / stop it / both (restart after updating the code) |
| `status [-w] [--json]` | Terminal summary; `-w` redraws every 3 s, which suits IntelliJ's terminal tool window |
| `url` | Print the address, secret included |
| `rotate` | Create a new secret; old links stop working |
| `run` | Run in the foreground; Ctrl+C stops it |

Options: `--port N` serves on another port (default 47813, remembered); `--no-open` makes `open` only start it.

- The address is stable (`http://127.0.0.1:47813/<secret>/`), so it can be bookmarked. In a background
  tab the title still shows `(N) AI ops` when agents need you.
- **Tools, skills, MCP servers and instruction files** can only be read from a live Copilot session.
  Whenever the dashboard is used inside the Copilot app it saves them to `artifacts/inventory.json`, and
  the browser version reuses that snapshot, labelled with its age, so it can be out of date. Until a
  snapshot exists the Context tab says so; usage, cost and the suggestions that do not need the inventory
  still work. The "Background tasks" card exists only in the app, and the on/off switches and removing
  things are locked here (see [Switching things on and off](#switching-things-on-and-off) and
  [Cleaning up](#cleaning-up)). The "Removed items" card still lists what is in the bin.
- The server keeps running until you stop it or reboot. It does not start at login, so run `ai-ops open`
  (or `ai-ops start`) again after a reboot. The launcher finds a suitable Node.js automatically,
  including through nvm.
- IntelliJ: add `ai-ops open` under Settings → Tools → External Tools for a menu entry, or keep
  `ai-ops status -w` open in the terminal tool window.

## Agents tab

Every session (app chats, projects, IDE sessions) with a live state:

| State | Meaning |
| --- | --- |
| Waiting | Needs you: an unanswered `ask_user`, a plan approval, or a permission request pending for 2 s or more |
| Running | A turn, tool call or subagent is in progress |
| Error / Stale | An interruption or recent failure; or marked running but no live process holds it |
| Idle / Closed | Loaded but quiet / not loaded |

Also shown: context fill, model, AIU, origin (workflow, automation, parent session), background
tasks of the host session, runtimes (processes hosting sessions) and MCP server health.

## Context & tools tab

- **What to improve**: ranked recommendations with evidence (failed MCP servers, cache rewrites after
  idle gaps, loaded-but-unused tools, fixed overhead, auto-compactions, slow approvals, unused skills and agents).
- **Tools: offered vs. used**: every tool the session offers, whether it is loaded into each request
  or on demand, and how often it was really called. Filter, sort, or click a source tile.
- **Skills, MCP servers, instruction files**: what each one adds to every request, how often it is
  really used, a switch to turn it off for the session, and a tick box to remove it for good
  (see [Cleaning up](#cleaning-up)).
- **Removed items**: what you removed, waiting to be restored or deleted forever.
- **Agents, big outputs, cost (AIU), approvals, per-session table.**
- Window selector (24 h to all time). "Analyse this session" scopes everything to one session.

## Switching things on and off

The Skills, MCP servers and Instruction files cards have a switch on every row.

| Card | What the switch does |
| --- | --- |
| Skills | Removes the skill from the session, so its listing (name and description) stops being sent with every request |
| MCP servers | Stops or starts the server; its tool definitions leave or enter every request |
| Instruction files | Leaves an `AGENTS.md`, `copilot-instructions.md` or `*.instructions.md` file out of the session's instructions |

- **Per session, not permanent.** A switch changes only the session that opened the dashboard (the
  card names it), never your saved settings. Make permanent changes in the app's Customize panel.
- **Applies from the next message**, which usually pays a one-time prompt-cache miss. While something is
  off, its cost is shown dimmed (`off (≈ N)`), so you can see what you are saving.
- **Only inside the Copilot app.** In a browser or IntelliJ the switches are locked, because only the
  session that hosts the dashboard can change itself.
- **Prompt files cannot be switched:** Copilot has no setting for them.
- A change Copilot refuses puts the switch back and says why on that row. A server that fails to start
  shows its error there too.
- After a change Copilot empties its tool list for a while. The dashboard keeps the last list it saw,
  marked "tool list not refreshed yet", until Copilot reports again. Rebuilding the list by force is
  avoided on purpose: the rebuilt list lacks the loaded-versus-on-demand flags the analysis needs.
- **Skills and MCP servers are read back from Copilot** after every change, so what you see is what
  Copilot reports. Instruction files are different: Copilot cannot report which files are off, so the
  dashboard remembers the ones it switched off, per session (ids only, in `artifacts/toggles.json`), and
  applies them again when the extension loads. The first change there may switch back on a file you had
  turned off in the Customize panel, and a file that starts switched off stays locked: turn it on in the app.

## Cleaning up

Switching something off only changes one session. To get rid of what you no longer want, tick it and
remove it. Nothing is deleted at that point: it moves to a bin, and you decide later whether to put it
back or delete it forever.

| Kind | What can be removed | What happens |
| --- | --- | --- |
| Skills | A skill folder in `~/.agents/skills`, `~/.copilot/skills` or `~/.claude/skills` | The folder moves to the bin; Restore puts it back |
| MCP servers | A server you added in `~/.copilot/mcp-config.json` | Its entry leaves that file for the bin; Restore adds it back |
| Instruction files | A user-level `AGENTS.md`, `copilot-instructions.md`, `CLAUDE.md`, `GEMINI.md` or `*.instructions.md` inside a dot-folder of your home folder | The file moves to the bin; Restore puts it back |

1. **Tick** the boxes at the start of the rows. The box in a card's header ticks every row currently
   shown, so filter first. A bar with the count appears at the bottom of the page.
2. Press **Remove…**. A dialog lists exactly what will move and from where, with a note for anything
   that deserves a second look. Nothing has changed yet; **Cancel** leaves everything as it is.
3. Confirm with **Move N items to the bin**. Every item is checked again first: one that changed since the
   dialog opened is skipped and reported, and a dialog older than five minutes is refused outright.

The **Removed items** card lists the bin. **Restore** puts an item back where it was (and refuses if
something is already there), **Delete forever** is the only step that cannot be undone, and
**Empty the bin…** deletes everything in it forever, after asking.

- **Only your own files can be removed.** Built-in, plugin, repository and app-provided skills, and
  servers or instruction files that come from anywhere else, have no tick box, and the row says why.
- **Sessions cannot be deleted here.** The dashboard never removes a session; use the Copilot app.
- **Instruction files are offered only when the session that opened the dashboard loads them.** Copilot
  reports them per session, and a chat without a project often has none.
- **The bin is `artifacts/removed/`** inside this extension's folder, readable only by you and not
  committed. An MCP server keeps its settings there, including any keys or tokens, until you delete it
  forever.
- **Running sessions are not changed.** They may keep what they loaded, or fail to read a file that was
  removed. The dashboard asks Copilot to reload skills and instruction files right after a clean-up,
  for the session that opened it. An MCP server stays connected until its session restarts; switch it
  off (above) to stop using it now.
- **Shared folders.** `~/.agents/skills` and `~/.claude/skills` are read by other AI tools too, which
  lose the skill as well. The skills CLI's lock file (`~/.agents/.skill-lock.json`) is left unchanged,
  so that tool may still list a skill you removed; the dialog warns about it.
- A symbolic link is moved as a link: what it points to is never touched.
- The MCP settings file is rewritten in one step but without any lock shared with Copilot, so do not
  edit MCP servers in the app while a clean-up runs.
- **Only inside the Copilot app**, like the switches. In a browser or IntelliJ the bin is listed but
  nothing can be removed or restored. The canvas actions an agent can call never remove anything.

## Where the data comes from

Everything it reads is local: `~/.copilot/data.db`, `session-state/*/events.jsonl`, `inuse.<pid>.lock`
files, `ps`, and the SDK session RPC of the session that loaded the extension. It reads only, except for
what you switch on or off, and what you remove, restore or delete forever above; those happen only when you click.

- Prompts, commands and tool arguments are never displayed. Session titles and MCP error text are.
- The tool, skill, agent, MCP and instruction inventory is the **host session's**; usage counts cover
  all sessions. Outside the app it is the last snapshot the app saved.
- Per-tool token costs are estimates calibrated to the exact total. Cold-cache AIU is an upper bound.
- Repository-trust prompts are not visible on disk, and IDE sessions only report what their event log records.

## Security

Inside the app the server binds to `127.0.0.1` on a random port behind a random token in the URL path.
The standalone server uses the same checks with a fixed port and a token that persists in
`artifacts/standalone.json`, so treat its address like a password (`ai-ops rotate` replaces it).
Requests need a matching Host, and cross-site Origin / `Sec-Fetch-Site` values are rejected. POST is
JSON-only with a 4 KB cap (64 KB for the clean-up requests, which carry the ticked items). Preferences (tab,
window, filters, collapsed cards) are stored in `artifacts/prefs.json`.
Only three requests change anything outside the dashboard. `POST api/toggle` accepts just a skill name, MCP
server name or instruction file id plus on/off. Clean-up takes two: `POST api/cleanup/plan` only inspects what
you ticked and returns a single-use plan id (valid for five minutes), and `POST api/cleanup/apply` runs that
plan and nothing else, after checking every item again. Clean-up requests must also carry an `Origin` that is
exactly this server and `Sec-Fetch-Site: same-origin`. The paths it can touch are the ones listed under
[Cleaning up](#cleaning-up); a ticked row only names an item, never a path. The standalone server refuses all
three, and answers `GET api/cleanup/bin` (the list) only.

Files in `artifacts/` are readable only by you (mode 0600, folders 0700). The inventory snapshot holds tool,
skill and agent names, sizes and MCP error text; `toggles.json` holds the ids (paths) of switched-off
instruction files; `removed/` holds what you removed, including MCP server settings with any keys or tokens
until you delete them forever; the standalone log holds no secret.

Footprint: the extension adds no tools, hooks or prompt text to your sessions. Its only cost is its
one-line entry in the canvas catalog (a few dozen tokens).

## Layout

`extension.mjs` canvas wiring and actions (`get_status`, `get_context_report`, `refresh`) ·
`standalone.mjs` + `ai-ops` the command-line launcher and terminal summary ·
`lib/` collectors and analysis (`removable.mjs` decides what may be removed, `cleanup.mjs` plans and applies
removals and runs the bin) · `ui/` the dashboard (plain ES modules, no build step) ·
`test/` tests for the switches and the clean-up against a mock session and temporary home folders
(`node --test`, no dependencies, never touches your real files).
UI edits need only a page reload; edits to `lib/` or `extension.mjs` need `extensions_reload`, and
`ai-ops restart` for the standalone server.
