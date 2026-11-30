# ai-ops

A personal dashboard for the GitHub Copilot app. One place to see every agent session and its
status, plus an analysis of context and tool usage so you can spot waste.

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
- **Tools, skills and MCP servers** can only be read from a live Copilot session. Whenever the dashboard
  is used inside the Copilot app it saves them to `artifacts/inventory.json`, and the browser version
  reuses that snapshot, labelled with its age, so it can be out of date. Until a snapshot exists the
  Context tab says so; usage, cost and the suggestions that do not need the inventory still work.
  The "Background tasks" card exists only in the app.
- The server keeps running until you stop it or reboot. The launcher finds a suitable Node.js
  automatically, including through nvm.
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
- **Skills, agents, big outputs, cost (AIU), approvals, per-session table.**
- Window selector (24 h to all time). "Analyse this session" scopes everything to one session.

## Where the data comes from

All read-only and local: `~/.copilot/data.db`, `session-state/*/events.jsonl`, `inuse.<pid>.lock`
files, `ps`, and the SDK session RPC of the session that loaded the extension.

- Prompts, commands and tool arguments are never displayed. Session titles and MCP error text are.
- The tool, skill, agent and MCP inventory is the **host session's**; usage counts cover all sessions.
  Outside the app it is the last snapshot the app saved.
- Per-tool token costs are estimates calibrated to the exact total. Cold-cache AIU is an upper bound.
- Repository-trust prompts are not visible on disk, and IDE sessions only report what their event log records.

## Security

Inside the app the server binds to `127.0.0.1` on a random port behind a random token in the URL path.
The standalone server uses the same checks with a fixed port and a token that persists in
`artifacts/standalone.json`, so treat its address like a password (`ai-ops rotate` replaces it).
Requests need a matching Host, and cross-site Origin / `Sec-Fetch-Site` values are rejected. POST is
JSON-only with a 4 KB cap. Preferences (tab, window, filters, collapsed cards) are stored in `artifacts/prefs.json`.

Files in `artifacts/` are readable only by you (mode 0600). The inventory snapshot holds tool, skill and agent
names, sizes and MCP error text; the standalone log holds no secret.

Footprint: the extension adds no tools, hooks or prompt text to your sessions. Its only cost is its
one-line entry in the canvas catalog (a few dozen tokens).

## Layout

`extension.mjs` canvas wiring and actions (`get_status`, `get_context_report`, `refresh`) ·
`standalone.mjs` + `ai-ops` the command-line launcher and terminal summary ·
`lib/` collectors and analysis · `ui/` the dashboard (plain ES modules, no build step).
UI edits need only a page reload; edits to `lib/` or `extension.mjs` need `extensions_reload`, and
`ai-ops restart` for the standalone server.
