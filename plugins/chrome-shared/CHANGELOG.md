# Changelog

## 1.8.1 — 2026-12-09

Workaround: **anchored session windows are off by default.** In 1.8.0 they were on for everyone,
and agents of other plugins that keep windows of their own (CREK's scan and work windows) were
told by the `SubagentStart` hook and the skill to ask for an anchor they never get. Until that is
solved properly, anchors are opt-in.

- **`window.mode: "off"`** — new value and the default (`DEFAULTS`, the schema, and the user file
  written when there is no config). With it the browser is used as in 1.7.0: an `isolatedContext`
  window per session, logged-in sites in the shared main window. `shared` and `isolated` turn
  anchors on, as in 1.8.0.
- **The `SubagentStart` hook reads the config** (`hooks/subagent-context`, now Node): the user file
  and the project file, merged like `chrome-shared-window` does, the project looked for from the
  subagent's `cwd`, then `CLAUDE_PROJECT_DIR`. It adds its note only when anchors are on; with
  anchors off, no config, a config error or bad input it prints nothing and exits 0. It never
  writes a config file. About 20 ms.
- **`chrome-shared-default` skill**: "Which rules apply" first — an anchor line in the task, or
  `chrome-shared-config` (`anchored session windows: ON / OFF`). "When anchors are off" holds the
  1.7.0 rules word for word (taken from 1.7.0's skill); the anchor rules moved under "When anchors
  are on".
- `chrome-shared-window open` with anchors off refuses (exit 2) and says how to turn them on, unless
  given `--shared` / `--isolated`. `chrome-shared-config` prints `anchored session windows: ON/OFF`
  (`anchors` in `--json`); `init --mode` takes `off`, and defaults to it.
- Docs: README (*Session windows* — off by default, the modes table with `off`, the hook's
  conditions), this changelog, the marketplace descriptions.
- Tests: 34 (`off` default and written defaults, `anchorsEnabled`, the hook silent with no config /
  `off` / a broken config / bad input and speaking with `shared` / `isolated`, the project file
  winning in the hook, `open` refusing with anchors off without touching the browser).

## 1.8.0 — 2026-12-09

### Session windows with an anchor

- **One window per Claude session, shared by all of its agents.** Three agents of one session used
  to open three windows (or worse, work in a tab of the user's own window) and leave every tab open.
  Now the main session opens one window and hands its anchor id to every agent; each agent works in
  the tabs it opened itself and closes them; the session decides at the end what stays open.
- **The anchor** is the window's first tab, `assets/chrome-shared-anchor.html` (anchor logo and
  favicon): its URL and the page show the anchor id, the mode, and which session opened the window
  (session id and name, Claude PID, working directory). Windows are found again by that URL, never
  by an MCP `pageId` or an `isolatedContext` name — so a window survives the engine's idle restart,
  which used to orphan `isolatedContext` windows.
- **`bin/chrome-shared-window`** (on `PATH`): `open [--shared|--isolated] [--new]`,
  `tab --anchor ID --url URL`, `tabs`, `close-tab --tab N`, `close [--keep N,M]`, `list [--all]`.
  Tabs open in the background, in the right window (through the tab-numbering extension in the
  signed-in profile, through the browser context in an isolated window). A page that fails to load
  is closed again. `close-tab` refuses tabs outside the window and the anchor.
- **Modes** (1.8.1: both off by default, see above): `shared` — a window of its own in the shared, signed-in profile, not the
  user's window; `isolated` — a browser context of its own, without the user's logins. Isolated
  windows are an option now, no longer the default; a session can open one as an extra window
  (`open --new --isolated`) when logins would cross.
- **`chrome-shared-default` skill rewritten**: first check whether you have an anchor; agents
  without one send a `CHROME-SHARED ANCHOR REQUEST` and wait; never `new_page`; map `[N]` to
  `pageId` with `list_pages`; never use the `[selected]` page or a `pageId` you did not open;
  clean-up rules for the session. The table of numbering systems is corrected: `pageId` is one
  counter for all sessions and agents, not per session.

### Configuration

- **`chrome-shared.config.json`**, two levels of one format (`assets/chrome-shared.schema.json`,
  `version` 1, `chrome_shared_version`): the user file `~/.claude/chrome-shared.config.json`
  (`CS_USER_CONFIG`) and an optional project file (the nearest walking up from the working
  directory, not the home directory). The project file wins field by field. A file with errors is
  reported and not used.
- With no config at all, `chrome-shared-window open` and `chrome-shared-config` write the user file
  with the defaults (1.8.0: `window.mode: shared`; 1.8.1: `off`) and the plugin version; the project file is never
  created automatically.
- **`bin/chrome-shared-config`**: shows the effective setting and where it comes from, checks both
  files; `init --user|--project [--mode]` creates one.

### SubagentStart hook

- **`hooks/hooks.json`**: every subagent gets one note at its start — it is a subagent, and without
  a `chrome-shared anchor:` line it asks its session for one. Context only, blocks nothing; about
  60 tokens per subagent in every project. Without it, subagents took their task prompt for the
  user's and opened the session's window themselves (0 of 3 asked; with the hook 2 of 2 did).

### Other

- New `lib/` (`cs-cdp`, `cs-window`, `cs-session`, `cs-config`) and `tests/` (`node --test
  tests/*.test.mjs`, 28 tests on a fake browser and temporary config files).

## 1.7.0 — 2026-12-05

- Downloads without the "Save as" dialog in every session (isolated) window: the resident download
  keeper sets the download behavior on each one.

## 1.6.0 — 2026-11-17

- `chrome-shared-download --tab N --dir DIR`: downloads of one window into a chosen directory, with
  `BEGIN` / `DONE` lines per file.

## 1.5.2 and earlier

- 1.5.2 (2026-09-18): README rewritten for the public release; moved to the public marketplace.
- 1.5.1: the engine's idle threshold read live from settings.
- 1.5.0: idle shutdown of the shared engine after 2 hours.
- 1.4.0: MCP multiplexer — one engine, many lightweight stubs.
- 1.3.3: tab-number prefix on slow-loading pages.
- 1.3.2: default ports changed (CDP 9222 → 9226, proxy 9224 → 9227).
- 1.3.1: `[N]` numbers also for `file://` tabs.
- 1.3.0: engine without `npx` and telemetry, updated in the background.
- 1.2.0–1.2.1: `[N]` tab numbers visible to the user (also in isolated contexts).
- 1.1.0: renamed from chrome-stealth to chrome-shared.
