# Changelog

## 1.11.0 — 2026-12-19

The engine updates again. Since chrome-devtools-mcp 1.13.0 (2026-11-11) the package is built
inside devtools-frontend and its start file moved from `build/src/bin/chrome-devtools-mcp.js` to
`out/Default/gen/src/bin/chrome-devtools-mcp.js`. The wrapper had the old path fixed, so every
update since then was installed, found "broken" and deleted again ("update to X failed" in
`update.log`); the engine stayed on 1.12.0.

- **The start file comes from `"bin"` in the package's `package.json`** (`lib/cs-engine.mjs`, the
  only file that knows anything about the package) and is linked as `engine/<version>/entry`. The
  wrapper, new stubs and new mux daemons start `engine/current/entry`; another move of the files
  upstream needs no change here.
- **Compat link for running processes**: mux daemons and stubs of plugins up to 1.10.0 (they live
  for weeks, and the download keeper restarts a daemon with its old arguments) start the engine
  through `engine/current/` + the old fixed path on every engine start. When a new engine lacks that
  path, it is made a link to the real start file, so they keep working after the switch.
- **Smoke test before the switch**: a new engine must answer MCP `initialize` with its own version
  and `tools/list` with tools (`--browserUrl` at port 1, so the shared Chrome is never woken; 30 s
  limit) before `engine/current` points at it. On a failure `engine/current` stays, the new
  directory is removed, the reason goes to `update.log` (`engine X rejected: …`) and
  `~/.cache/chrome-shared/engine-failed`; the same plugin version does not download that engine
  again for 7 days. The same file holds a version back by hand (README, *Engine updates*, with the
  way back to the previous engine). A failed `npm install` is only logged and retried at the next
  check, as before.
- **Self-heal**: an engine installed by an older plugin gets its `entry` link at the next session
  start, without network or npm.
- **Mux daemon**: an engine that exits before answering `initialize` fails the waiting calls at once
  with its exit code and error line (was: "Engine initialize timeout" after 30 s); a daemon started
  with the old fixed path under `engine/current/` uses `engine/current/entry` when it exists, and
  links `entry` itself when `engine/current` was switched back by hand to an engine without it.
- **Tool list cache**: the daemon tags `tools/list` results with the version of the engine that
  answered (`_meta["chrome-shared/engineVersion"]`), and the stub caches the list only when that is
  the version in `engine/current`. Right after a switch the daemon may still run the previous
  engine; its list was stored under the new version and hid the new tools until the next engine
  update. An untagged answer (an older daemon) is not cached. The cache moved to
  `~/.cache/chrome-shared/tools-manifest-v2.json` / `tools-manifest-v2-version.txt`: stubs of
  older plugins still write the old files, possibly under the wrong version, so those are not read.
- `CS_NPM_REGISTRY`: the registry asked for the latest version (default
  `https://registry.npmjs.org`; for tests).
- `tests/engine.test.mjs`: fake packages in every layout, a fake npm and a local registry stub,
  the wrapper's update worker and session start, the daemon and the stub, all in a temporary HOME.
- `assets/migrations.json` 1.11.0: no config changes.

## 1.10.0 — 2026-12-10

Every new window gets its desktop and icon, whoever opened it; programs can open a window in front;
a new user config shows every setting.

- **Window watch in the download keeper** (`lib/cs-window-watch.mjs`): the keeper already holds a
  CDP connection with target discovery, so every new page target is looked at once; one in a
  window not seen before means a new window — opened by `chrome-shared-window`, a program's script
  (CREK's batch), `new_page`, a raw CDP `Target.createTarget`, a link, or the user's Ctrl+N. With
  `experimental.window_desktop` on it goes to the configured desktop; with
  `experimental.window_icon` on, a window with an anchor gets its icon a few seconds later (when
  `chrome-shared-window open` drew it already, that costs one `xprop`). Settings: the user file,
  plus for an anchored window the project file of the directory the anchor names. Windows open when
  the keeper connects are never moved. A window without an anchor keeps Chrome's icon unless a
  session's `new_page` opened it (the `PostToolUse` hook, as before). Off with `CS_WINDOW_WATCH=0`.
- **A program's window shows the program's name on its icon** (`CREK`), in `open`, the hook and the
  watch alike: such a window may be shared by sessions.
- **`chrome-shared-window open --owner … --front`**: a new window in front, focused — for a window
  the user is to look at now (CREK's batch of postings). `open --json` also gives
  `anchor_target_id`.
- **The anchor carries `name_source`** (`derived` / `user`), so the icon of an anchored window
  drawn by the watch treats a derived session name as no name, as `open` does.
- **A new user config has every section** with its default (off), the same as a migrated file
  (built from the `add` steps of `assets/migrations.json`): written on first use and by
  `chrome-shared-config init --user`. A project file (`init --project`) still holds only
  `window.mode` — a section with defaults there would turn off what the user file turned on.
- `assets/migrations.json` 1.10.0: a note for users with the desktop module on.

## 1.9.0 — 2026-12-10

Windows that programs order, and foreign anchors. Experimental: a taskbar icon of its own for
each session window, and a virtual desktop for new session windows. Both off by default.

- **Programs order their windows here** — chrome-shared is the one place that opens windows with
  an anchor. `chrome-shared-window open --owner <program> --role <role> [--name <name>] [--scope
  session|browser] [--shared|--isolated]`: the window of that owner, role, name and scope — the one
  already open, or a new one (behind the user's window, like every anchored window). Its anchor id
  is fixed, `<owner>-<role>[-<name>]` (`-s<session short>` added for scope `session`), so the same
  order finds the same window, after a browser restart too. Scope `browser`: one window for every
  session (CREK's work window); `session` (the default): the ordering session's own. **Independent
  of `window.mode`** — it works with anchors off; the mode is only the default of a session's own
  window. The program hands its agents the usual `chrome-shared anchor: <ID>`. CREK 1.14 is the
  first to use it (`crek-work`, `crek-scan-YYYYMMDD-HHMM`).
- **The anchor page** shows, for a program's window, the program, its purpose and who shares it;
  title `chrome-shared window <ID> — <program>`. Session windows look as before.
- **One lock and one overview** for every owner: `list --all` shows each window with its owner
  (`--owner P` filters); an order never takes another owner's window, and a fixed id held by
  another window is refused.
- **CREK's own anchors from before 1.14** (`crek-work-anchor.html`, `crek-anchor.html?scan=…`) are
  read as `crek-work` / `crek-scan-<name>`, so windows open across the update keep working; they
  are never created.
- **Foreign anchors** (compatibility with a program that keeps anchor pages of its own): declared
  in the config, `anchors.foreign: [{owner, url_contains, id_param}]` — a tab whose URL contains
  `url_contains` is the anchor of a window of `owner`, id `<owner>-<value of id_param>` (none: one
  window, id `<owner>`); its mode is read from its browser context. `tab`, `tabs`, `close-tab` and
  `list` work on it, and an agent given its id works there; `close` refuses — its owner closes it.
  The lists of the user file and the project file add up (the same owner and id_param: the
  project's). `chrome-shared-config` lists them. Every command now reads the config (a broken file
  only drops the foreign anchors, with a warning; `open` of a session window still stops on it).
- **`tab --file PATH`** (a local file, e.g. a PDF to show the user) and **`tab --url about:blank`**
  (a script's own tab, no `[N]`); `open` takes `--url` / `--file` too, for tabs in the window at once.
- **`close --if-empty`**: closes the window only when nothing but its anchor is left; otherwise it
  closes nothing and names what is there.
- **Agents** (`chrome-shared-default` skill): a line `chrome-shared anchor: <ID>` counts whatever
  the config says; for a program's window that is gone (exit 3), an agent runs the program's own
  reopen command when its task gives one, and asks only if that fails. New section *Windows of
  programs*.
- Anchor ids: up to 128 characters (letters, digits, `-`, `_`).

- **`experimental.window_icon`** in the config (user and project file, merged field by field):
  `enabled` (default `false`), `source` — `session_name` (the first `session_name.words` words of
  the session's name, at most `session_name.max_chars` characters; defaults 1 and 5; a session
  without a name of its own — none, or one Claude Code derived from the directory (`nameSource`
  `"derived"`) — uses the directory), `directory` (the working directory's name, at most
  `directory.max_chars`, default 10) or `text` (1–3 lines of up to 10 characters).
  `"CREK - Rekrutacje automatyczne v2"` with 1 word and 6 characters gives `CREK`.
- **Independent of anchored windows**: `chrome-shared-window open` gives an anchored window its
  icon; a new `PostToolUse` hook on `new_page` (`hooks/session-window`) gives one to the window of
  any new tab, in every `window.mode` — in `off` the shared main window shows the icon of the
  session that opened a tab there last. With the module off the hook only reads the config
  (~30 ms) and never talks to the browser; on, ~2 s for the first tab of a window, ~0.1 s after.
- **How**: the icon (the Chrome logo with the text in white with a black outline, font size
  fitted automatically) goes to the window through a hidden `.desktop` entry and the window's
  `_KDE_NET_WM_DESKTOP_FILE` property, so the panel shows that icon for that window only. KDE
  Plasma on X11 only (tested on Plasma 5.27); anywhere else one warning line (`open`) or silence
  (the hook), and nothing else.
- **The Chrome logo is not shipped**: it is read from the user's own Chrome installation when the
  icon is drawn (`CS_WINDOW_ICON_LOGO` overrides; `none`, or no logo found: a plain dark disc).
  The shared Chrome draws the PNG itself (`OffscreenCanvas` in a hidden `about:blank` target).
- **Cleanup**: `chrome-shared-window close` removes the window's icon files; leftovers are removed
  by the next `open` and by the download keeper's minute cleanup (`CS_CLEANUP=0` turns it off).
- **Config**: merging and checks are now generic for every setting (unknown fields reported at
  every level; the origin of each setting by its dotted path in `chrome-shared-config --json`).
  `chrome-shared-config` shows the window icon's state and why it would do nothing here.
- **`experimental.window_desktop`**: `enabled` (default `false`), `desktop` (a number, 1 = the
  first desktop; `"last"` or `"last-N"`, counted back from the number of desktops when the window is
  moved — on GNOME's dynamic workspaces `"last"` is the empty workspace at the end, so each window
  gets one of its own; or a name, matched without regard to case; digits that name no desktop
  count as a number), `if_missing` (`stay` — leave the window where it opens, the default; `last`;
  also used for a `"last-N"` before the first desktop). A window is
  moved once, when it opens: on `chrome-shared-window open` when that opens it, and after a
  `new_page` that opened a new window (the same hook, renamed `hooks/session-window`); a tab added
  to a window that was open already never moves it. Independent of `window.mode` and of the icon.
- **How**: a `_NET_WM_DESKTOP` request to the window manager through `xdotool` or `wmctrl`, the
  window found like the icon's, then read back (a request the window manager ignored gives a
  warning). Tested on KDE Plasma 5.27 on X11; by the standard GNOME, XFCE and other X11 desktops,
  and KDE / GNOME on Wayland through Xwayland (untested). Sway and Hyprland (no EWMH desktops),
  Windows (only a program's own windows) and macOS (no public interface): one warning line and
  nothing else. The current desktop is never switched; desktops are never created or removed.
  `chrome-shared-config` shows which desktop the setting means now.
- **Docs**: the browser's profile is described as what it is — a profile of its own
  (`~/.cache/chrome-devtools-mcp/chrome-shared-profile`), separate from the user's everyday Chrome,
  with the logins made in it. The `shared` and `isolated` texts (README, skill, schema, anchor
  page, code comments) no longer call it the user's profile or the user's logins.
- **Config migration after an update** (modelled on CREK's): the user file
  (`~/.claude/chrome-shared.config.json`) written for an older chrome-shared is brought up to the
  plugin's version once, on the first `chrome-shared-window` command (any) or `chrome-shared-config`
  of the new version (`lib/cs-migrate.mjs`). Before 1.9.0 an update only printed a note, so the new
  sections never reached the file. The settings added since the file's `chrome_shared_version` are
  written with their defaults (all off: nothing changes until edited) and `chrome_shared_version`
  is set; the user's values (`window.mode` included) and sections the file has already are kept,
  and the text changes as little as possible (new members before the closing brace in the file's
  own indentation, the version replaced in place; rewritten whole only when that fails). A backup
  first: `<config dir>/chrome-shared-backups/chrome-shared.config.json.<old version>.<YYYYMMDD-HHMM>`
  (0600 in a 0700 directory, the newest 10 kept). What was added is printed (`chrome-shared-window`:
  stderr; `chrome-shared-config`: at the top, `--json`: `migration`). Two sessions at once: a lock
  file next to the config, the file re-read under the lock, a temporary file renamed over it; a file
  changed meanwhile is left for the next run. A symlinked user file: the target is updated. Not
  migrated: a file with errors (reported as before), one for a newer plugin, and the project file
  (it overrides only the fields it sets; `chrome-shared-config` notes its old version with a text
  that says so). The steps are data, `assets/migrations.json`: 1.8.0 `window.mode` (`off`, for a
  file without `chrome_shared_version` only), 1.8.1 a note when the file keeps `shared` /
  `isolated` (1.8.0 wrote `shared` by itself), 1.9.0 `anchors.foreign`,
  `experimental.window_icon`, `experimental.window_desktop`. Tests: `tests/migrate.test.mjs`
  (every added value equals the plugin's default, the effective settings are the same before and
  after, layouts, once only, the lock, four processes at once, the CLIs, the real user file never
  touched).
## 1.8.2 — 2026-12-10

Tab numbers in PDF tabs, and a browser that follows plugin updates.

- **`[N]` in PDF tabs and other pages that overwrite the title.** Chrome's PDF viewer sets the tab
  title (the PDF's Title or the file name) after the extension's content script, so PDF tabs had
  no number. The content script stays the main mechanism, unchanged. The extension's background
  now watches title changes too: when a tab of an http, https or file page still lacks its own
  `[N]` 800 ms after a title change or the end of a load, it writes `[N] <shown title>` into the
  page (`chrome.scripting`). Not limited to PDF: any page whose title ends up without the number.
  `chrome://` pages and the extension store are skipped.
- **Guard:** at most 5 background restores per tab within 10 s. One more needed restore stops
  them in that tab until it loads a new page (another address or a reload); then the count starts
  from zero. Only background restores count; the content script is not limited.
- **Extension 1.1.0:** permission `scripting`, `host_permissions` for http, https and file, the
  background as a module (`title-guard.js` holds the pure logic).
- **The running browser switches to the extension of the installed plugin version.** Chrome kept
  the extension of the plugin version that first started the lazy proxy (the proxy loads it from
  its own directory, only on a cold start of Chrome, and is never replaced), so a browser started
  under 1.5.2 ran the 1.5.2 copy through every later update. The download keeper, which a newer
  plugin version does replace on the next Claude session start, now checks on connecting to Chrome
  and every 10 s that the only tab-numbering extension in it is the copy of its own version, and
  otherwise swaps it in place (`lib/cs-tabnumbers.mjs`): the old copy is uninstalled, the new one
  loaded. No Chrome restart; windows and tabs stay open, and tabs keep their numbers (the new copy
  takes over the `[N]` the tabs show, or the one hidden in a PDF tab's page). A failed load puts
  the old copy back; a refused uninstall leaves the old copy alone. A copy disabled in Chrome is
  left disabled; `CS_TAB_NUMBERS=0` turns this off too.
- **Leftover plugin processes.** The lazy proxy and the mux server are singletons that no newer
  version ever replaced (a user's machine had a 1.5.2 proxy from October and a 1.6.0 mux server
  serving sessions of 1.8.0). Every minute the download keeper now (`lib/cs-procs.mjs`, from
  `ps` and `ss`): stops session stubs whose Claude session is gone (no `claude` among their
  ancestors); replaces an older mux server, only while its engine is not running, with its own
  version's copy (same engine and flags; connected stubs reconnect on their next call); replaces
  an older lazy proxy, only with no open connection on its port. Only the user's own processes,
  only scripts of a versioned plugin directory, and a singleton only when it listens on the
  keeper's own socket or port; never Chrome. Stubs of live sessions stay, whatever their version:
  they end when their session ends. Off with `CS_CLEANUP=0`.
- The session stub also exits when its parent process is gone (checked every 30 s), not only when
  the session closes its stdin.
- Tests: 74 (40 new: the title check and the guard as pure functions, number takeover, the sync's
  plan and CDP steps on a fake browser, the cleanup plan on `ps`/`ss` text shaped after a real
  machine, and stopping/replacing on test processes).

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
  chrome-shared profile, through the browser context in an isolated window). A page that fails to load
  is closed again. `close-tab` refuses tabs outside the window and the anchor.
- **Modes** (1.8.1: both off by default, see above): `shared` — a window of its own in the chrome-shared profile (its own, separate from
  the user's everyday Chrome) with the logins made in it, not the shared main window; `isolated` —
  a browser context of its own, without any logins, not even those of the chrome-shared profile. Isolated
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
