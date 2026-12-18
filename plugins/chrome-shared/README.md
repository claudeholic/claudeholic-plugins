# chrome-shared

Shared Chrome automation for Claude Code — one browser, many sessions. Linux only.

## Features

- **Multi-session** — many Claude sessions on one Chrome, with a profile of its own (`~/.cache/chrome-devtools-mcp/chrome-shared-profile`, separate from your everyday Chrome) and the logins made in it, shared by all sessions.
- **A window per session** — by default every session opens its pages in an `isolatedContext` window of its own, and logged-in sites as tabs in the shared main window (as before 1.8.0).
- **Anchored session windows** (1.8.0, **off by default** since 1.8.1) — turned on in the config: each Claude session works in a window of its own, shared by all of its agents and marked by an *anchor* tab that says which session opened it. In the chrome-shared profile with its logins (`shared`) or isolated (no logins at all), set per user or per project. See *Session windows* below.
- **Windows of programs and foreign anchors** (1.9.0) — a plugin (e.g. CREK) orders a window with an anchor of its own (`chrome-shared-window open --owner …`), in any `window.mode`; another program's own anchor pages can be declared in the config and are then used like chrome-shared's. See *Windows of programs* below.
- **Window icon** (1.9.0, **experimental, off by default**) — turned on in the config: each session window gets a taskbar icon of its own (with or without anchors), the Chrome logo with a short text (from the session's name, the directory's name or the config). KDE Plasma on X11 only so far; elsewhere it does nothing. See *Window icon (experimental)* below.
- **Window desktop** (1.9.0, **experimental, off by default**) — turned on in the config: each new session window is moved to one virtual desktop (workspace), chosen by number, name, `last` or `last-N`, so that the sessions' browser windows do not land on the desktop you work on. X11 window managers with standard virtual desktops (tested on KDE Plasma on X11); elsewhere it does nothing. See *Window desktop (experimental)* below.
- **Lazy launch** — Chrome starts on the first browser-tool call, not at session start. Sessions that never touch the browser never start it.
- **Numbered tabs** — a bundled extension prefixes every tab title (http, https, file) with `[N]`, giving the user and Claude a shared language for pointing at tabs. Numbers are stable across navigation and reload, and never reused after a tab is closed. PDF tabs and other pages that set the title after the extension (Chrome's PDF viewer does) get the number back from the extension's background, at most 5 times per tab in 10 s until the tab loads a new page. When the plugin is updated, the download keeper swaps the extension in the running browser for the new version's copy on the next Claude session start, without restarting Chrome and keeping the tab numbers.
- **MCP multiplexer** — one shared `chrome-devtools-mcp` engine for all sessions, lightweight stubs per session (~46 MB instead of ~140 MB), routing through a Unix socket and a mux daemon.
- **Idle shutdown** — the shared engine shuts down after a period with no `tools/call` (default 2 hours, configurable via `CS_ENGINE_IDLE_MS`). The next call starts it again transparently; tabs in Chrome survive engine restarts.
- **Low memory footprint** — no resident `npx` process, no Google telemetry watchdog, engine installed once into `~/.cache/chrome-shared` and started directly with `node`. A background job keeps the engine up to date; a new engine version is switched to only after a smoke test, and the log is `~/.cache/chrome-shared/update.log`. See *Engine updates* below.
- **Downloads without dialogs** — isolated windows never open the system "Save as" dialog that an agent cannot see. Chrome would show it there by default (CDP-created contexts ignore the profile's "don't ask" setting), so a small resident keeper (`chrome-download-keeper.mjs`, started by the MCP wrapper, one per user) holds a CDP connection and sets `Browser.setDownloadBehavior` on every such window: files go silently to `<XDG download dir>/chrome-shared/` (`CS_DOWNLOAD_DIR`). For a task-specific directory and a report of each finished file, `chrome-shared-download --tab N --dir DIR` takes over one window while it runs. See the `chrome-shared-default` skill.
- **Regular-browser behavior** — Chrome launches without automation markers (`navigator.webdriver = false`, no `--enable-automation`), avoiding CAPTCHA triggers on sites like LinkedIn or claude.ai. This does **not** solve or bypass CAPTCHAs — it merely avoids provoking them.

## Session windows (1.8.0)

All Claude sessions on the computer share one Chrome, which the user can use too. It is not the
user's everyday Chrome: it runs with a profile of its own (`~/.cache/chrome-devtools-mcp/chrome-shared-profile`,
`CS_PROFILE`), and its logins are the ones made in this browser. The user's everyday Chrome
profile (`~/.config/google-chrome`) is not used.

**Off by default (since 1.8.1).** With `window.mode: "off"` — the default, also when there is no
config — nothing below applies: every session (and its agents) opens pages with `new_page` in an
`isolatedContext` window of its own, logged-in sites as tabs in the shared main window, as before
1.8.0 (the `chrome-shared-default` skill, "When anchors are off"), and the `SubagentStart` hook
adds nothing. Anchors are turned on by setting `window.mode` to `shared` or `isolated` (below).

**With anchors on**, each session works in **its own window**, and **all agents of that session
work in that one window**, each in the tabs it opened itself.

**The anchor.** The first tab of the window is the anchor page (`assets/chrome-shared-anchor.html`,
with the plugin's anchor logo and favicon). Its URL carries the anchor id (e.g. `db71c497-1`), the
mode and who opened the window: the session id and name, the Claude process PID and the working
directory; the page shows them, so the user can tell which session a window belongs to. Scripts
find the window again by this URL — never by a stored window id, an MCP `pageId` or an
`isolatedContext` name — so it keeps working when the shared engine restarts after idling (the
engine forgets its `isolatedContext` names; the anchor tab stays in Chrome).

**How it is used** (the `chrome-shared-default` skill has the full rules):

1. The **main session** (the one the user talks to) runs `chrome-shared-window open` and gets the
   anchor id. Running it again returns the same window. The window opens behind the user's window
   and does not take the focus.
2. It passes the line `chrome-shared anchor: <ID>` to every agent that may use the browser. By
   default every agent gets the same anchor.
3. An agent opens tabs with `chrome-shared-window tab --anchor <ID> --url <URL>` (it prints
   `[N] | URL`), finds the tab's `pageId` in `list_pages` by its `[N]`, works only in its own tabs
   and closes them with `close-tab` when done. `new_page` is not used.
4. An agent **without** an anchor opens nothing: it ends its turn with a `CHROME-SHARED ANCHOR
   REQUEST`, and the session resumes it with the anchor.
5. At the end the session decides what stays open (sometimes the task is to find pages and leave
   them for the user) and closes the rest: `close --anchor <ID>` or `close --anchor <ID> --keep N,M`.

**Modes.**

| Mode | Where | Logins | When |
|---|---|---|---|
| `off` (default) | no anchored windows: an `isolatedContext` window per session (`new_page`), logged-in sites in the shared main window | those made in the chrome-shared profile, only in the shared main window | as before 1.8.0 |
| `shared` | an anchored window of its own in the chrome-shared profile (separate from your everyday Chrome) — not the shared main window | those made in the chrome-shared profile (LinkedIn, claude.ai, …) | sessions with several agents |
| `isolated` | an anchored window in a browser context of its own (like incognito), created over CDP | none, not even those of the chrome-shared profile | testing a web app logged out or as another user; logins that would cross |

The mode comes from the config (below) or a flag. With anchors on, a session can also open an
extra window in the other anchored mode for one part of a task (`open --new --isolated` /
`--new --shared`), with an anchor of its own. With anchors off, `chrome-shared-window open` refuses
(exit 2) unless given `--shared` / `--isolated`.

**The `SubagentStart` hook** (`hooks/hooks.json`). A subagent cannot tell that it is one: it sees
the same session id and Claude PID as the main session, and its task prompt reads like a user's
message — in tests, subagents without an anchor took themselves for the main session and opened
the window on their own. The hook reads the config (the user file and the project file, merged as
below; the project is looked for from the subagent's working directory, then `CLAUDE_PROJECT_DIR`)
and **only when anchors are on** adds one note to the subagent's context at its start (it is a
subagent; without a `chrome-shared anchor:` line it asks for one) — about 70 tokens per subagent
of such a project, also for subagents that never use the browser. With anchors off, with no config
or with a config error it prints nothing. It is **context only — it blocks nothing**, never writes
a file, and takes about 20 ms.

## Windows of programs (1.9.0)

chrome-shared is the one place that opens windows with an anchor. A program — a plugin such as
CREK — that needs windows of its own for its agents **orders** them instead of building them:

```bash
chrome-shared-window open --owner crek --role work --scope browser --shared
chrome-shared-window open --owner crek --role scan --name 20261210-2130 --scope browser --isolated
```

- The window gets chrome-shared's anchor page with the program's name, the window's purpose and
  who shares it, and a **fixed anchor id**: `<owner>-<role>[-<name>]` (`crek-work`,
  `crek-scan-20261210-2130`; with `--scope session`, the default, `-s<8 characters of the session
  id>` is added). Ordering again returns the same window; after a browser restart the same order
  opens it anew under the same id.
- `--scope browser`: one window for every session; `--scope session`: the ordering session's own.
- **It does not depend on `window.mode`**: a program gets its window with anchors off too.
- The program gives its agents the usual line `chrome-shared anchor: <ID>`; for them nothing
  differs (`tab`, `tabs`, `close-tab`). `open --url/--file` opens tabs at once, `close --if-empty`
  closes the window only when nothing but its anchor is left.
- Owners do not clash: each has its own ids, one lock covers every order, `list --all` shows each
  window with its owner (`--owner` filters), and an order never takes another owner's window.
- CREK's own anchor pages from before CREK 1.14 count as `crek-work` / `crek-scan-<name>` until
  they are closed.

**Foreign anchors.** A program that keeps anchor pages of its own (one that does not order its
windows here) can be declared in the config, `anchors.foreign`:

```json
{ "anchors": { "foreign": [ { "owner": "myapp", "url_contains": "myapp-anchor.html", "id_param": "win" } ] } }
```

A tab whose URL contains `myapp-anchor.html` is then the anchor of a window of `myapp`, id
`myapp-<value of ?win=>` (without `id_param`: one window, id `myapp`); its mode comes from the
browser context the tab is in. `chrome-shared-window` lists it, opens and closes tabs in it, and
an agent given that id works there; `close` refuses — opening and closing such a window stays with
its owner. The lists of the user file and the project file add up (the same `owner` and `id_param`
in both: the project's entry).

## Configuration

| Variable | Default | Description |
|---|---|---|
| `CS_PROXY_PORT` | `9227` | Port for the lazy proxy |
| `CS_CHROME_PORT` | `9226` | Chrome CDP port |
| `CS_ENGINE_IDLE_MS` | `7200000` | Engine idle shutdown threshold (ms); `0` = never |
| `CS_TAB_NUMBERS` | `1` | Set to `0` to disable tab numbering (the proxy's load and the keeper's switch to a new version) |
| `CS_CLEANUP` | `1` | Set to `0` to stop the download keeper from ending orphaned session stubs, replacing an older idle mux server and lazy proxy, and removing leftover window-icon files |
| `CS_UPDATE_INTERVAL` | `21600` | Engine update check interval (seconds) |
| `CS_DOWNLOAD_DIR` | `<XDG download dir>/chrome-shared` | Where isolated windows save downloads (download keeper) |
| `CS_USER_CONFIG` | `~/.claude/chrome-shared.config.json` | Path of the user config file |
| `CS_STATE_DIR` | `$XDG_RUNTIME_DIR/chrome-shared` | Lock directory of `chrome-shared-window` (opening a window) |
| `CS_WINDOW_ICON_LOGO` | the user's Chrome logo | Window icon (experimental): the PNG under the text; `none` for a plain disc |
| `CS_WINDOW_ICON_DIR` | `~/.cache/chrome-shared/window-icons` | Window icon: where the PNGs go |
| `CS_APPLICATIONS_DIR` | `~/.local/share/applications` | Window icon: where the hidden `.desktop` entries go |

### Config files

Since 1.8.0 the window mode is set in `chrome-shared.config.json` (format: `assets/chrome-shared.schema.json`, like CREK's `crek.config.json`: `$schema`, a format `version` and the plugin version the file was written for). Two files of the same format:

| File | Scope |
|---|---|
| `~/.claude/chrome-shared.config.json` (env `CS_USER_CONFIG` overrides the path) | the user's default for every project; written with the defaults and the plugin version on first use (`chrome-shared-window open` or `chrome-shared-config`) when there is no config at all — since 1.10.0 with every section (`window.mode: "off"`, `anchors`, `experimental.window_icon`, `experimental.window_desktop`, all off), as a migrated file has them, so every setting is there to see |
| `chrome-shared.config.json` in the project (the nearest one walking up from the working directory, not the home directory itself) | one project, optional (never created automatically); wins over the user file field by field |

```json
{
  "$schema": "https://raw.githubusercontent.com/claudeholic/claudeholic-plugins/master/plugins/chrome-shared/assets/chrome-shared.schema.json",
  "version": 1,
  "chrome_shared_version": "1.8.1",
  "window": { "mode": "isolated" }
}
```

`version` is the format version, `chrome_shared_version` the plugin version the file was written for. Since 1.9.0 the format also has `anchors.foreign` (see *Windows of programs*), `experimental.window_icon` and `experimental.window_desktop` (see *Window icon (experimental)* and *Window desktop (experimental)*). `window.mode`: `off` (default when no file sets it — no anchors), `shared` or `isolated`. The effective setting is built field by field: defaults, then the user file, then the project file, then a command-line flag (`chrome-shared-window open --shared` / `--isolated`). A file with errors is reported and not used (`open` stops with exit 2 unless a flag is given). `chrome-shared-config` shows the effective setting and checks both files; `chrome-shared-config init --user|--project [--mode shared|isolated]` creates one.

Example: the user file keeps the default (`off`, everything works as before 1.8.0 — CREK included), a project whose sessions run several browser agents at once has a file with `"mode": "shared"`, and a web app's test project one with `"mode": "isolated"`, so its test sessions never see the logins of the chrome-shared profile.

### After a plugin update (1.9.0)

Claude Code runs nothing when a plugin is updated, so the user file is brought up to date the first time a newer chrome-shared reads it: on the first `chrome-shared-window` command (any of them) or `chrome-shared-config` of that version, once.

- The settings added since the file's `chrome_shared_version` are written into it with their defaults — all of them off, so nothing changes until you edit them; you just see the new sections. `chrome_shared_version` is set to the plugin's version.
- Your own values are never changed (`window.mode` included), and a section you have already, even partly filled, is left as it is. The rest of the text stays as it was: the new sections go before the closing brace in the file's own indentation.
- Before the write, a backup: `~/.claude/chrome-shared-backups/chrome-shared.config.json.<old version>.<YYYYMMDD-HHMM>` (file `0600`, directory `0700`, the newest 10 kept).
- What was added is printed (by `chrome-shared-window` on stderr, by `chrome-shared-config` at the top; `--json`: `migration`).
- Not touched: a file with errors (reported as before, fix it and the next run migrates it), a file for a newer plugin, and the **project file** — it overrides only the fields it sets, so nothing is missing there; `chrome-shared-config` notes its old version.
- Two sessions at once: a lock file next to the config (`chrome-shared.config.json.migrating`), the file re-read under it, written to a temporary file and renamed over the old one; a file you change in the same moment is left alone until the next run.
- The steps are data, `assets/migrations.json` (per version: `add` a setting with its default, or an `info` note); each new version that adds settings appends its entry.

A user file from 1.8.1, and the same file after the update to 1.9.0:

```json
{
  "$schema": "…/chrome-shared.schema.json",
  "version": 1,
  "chrome_shared_version": "1.8.1",
  "window": {
    "mode": "off"
  }
}
```

```json
{
  "$schema": "…/chrome-shared.schema.json",
  "version": 1,
  "chrome_shared_version": "1.9.0",
  "window": {
    "mode": "off"
  },
  "anchors": {
    "foreign": []
  },
  "experimental": {
    "window_icon": {
      "enabled": false,
      "source": "session_name",
      "session_name": {
        "words": 1,
        "max_chars": 5
      },
      "directory": {
        "max_chars": 10
      }
    },
    "window_desktop": {
      "enabled": false,
      "if_missing": "stay"
    }
  }
}
```

`experimental.window_icon.text` and `experimental.window_desktop.desktop` have no default value, so they are not written; add them when you turn the module on (see the sections below).

## Window icon (experimental)

Off by default; turned on in the config (user or project file, merged field by field like the rest). Meant for telling apart, in the taskbar, the windows of several Claude sessions that share the one browser. **Independent of anchored windows**: the icon's settings and `window.mode` do not depend on each other.

- **Anchored windows** (`window.mode` `shared` / `isolated`) get the icon on `chrome-shared-window open`.
- **Every new window with an anchor** (1.10.0), whoever opened it — a program's window such as CREK's batch, a window an older version left, a foreign anchor — gets it from the download keeper, which watches the browser for new windows (a few seconds after it opens; when `open` drew it already, one `xprop`). **A program's window shows the program's name** (CREK), not a session's: it may be shared by sessions.
- **A window without an anchor and without a session** — the user's own Ctrl+N, a window a script opened over raw CDP — keeps Chrome's own icon: it belongs to no session and to no program, so there is no text to put on it.
- **Any window** gets it after the session's `new_page`: a `PostToolUse` hook (`hooks/session-window`, shared with the window desktop) finds the window of the new tab and gives it the session's icon (keyed by the anchor when the window has one, otherwise by Chrome's window id). In `window.mode` `off` logged-in pages go to the shared main window, so **that window shows the icon of the session that opened a tab there last** (and, as the user works in that main window too, the user sees that icon on it as well).
- **Cost of the hook**: with the module off (the default), a config with errors or an unsupported desktop it only reads the two config files and exits (about 30 ms, like the subagent hook) and never talks to the browser. On: the first tab in a window about 2 s (drawing, `kbuildsycoca`, finding the window), every further `new_page` in the same window about 0.1 s (one `xprop` while the window still carries its icon).

```json
{
  "version": 1,
  "chrome_shared_version": "1.9.0",
  "window": { "mode": "shared" },
  "experimental": {
    "window_icon": {
      "enabled": true,
      "source": "session_name",
      "session_name": { "words": 1, "max_chars": 6 }
    }
  }
}
```

| Field (`experimental.window_icon.…`) | Default | Meaning |
|---|---|---|
| `enabled` | `false` | turn the module on |
| `source` | `session_name` | where the text comes from: `session_name`, `directory` or `text` |
| `session_name.words` | `1` | how many first words of the session's name (1–3); a word is a run of characters with a letter or digit, so `-` is not one; each word goes on a line of its own |
| `session_name.max_chars` | `5` | at most this many characters of those words (1–30). `"CREK - Rekrutacje automatyczne v2"` with 1 word and 6 characters gives `CREK`. A session without a name of its own uses the directory: no name, or a name Claude Code derived from the directory (`nameSource: "derived"` in `~/.claude/sessions/<pid>.json`, e.g. `rekrutacje-96`). A name the user gave (`"user"`, or no `nameSource` in older Claude Code) is used |
| `directory.max_chars` | `10` | at most this many characters of the working directory's name (1–30) |
| `text` | — | for `source: "text"`: 1–3 lines of up to 10 characters, e.g. `["CREK"]` or `["Gry", "3D", "modele"]` |

What it does (on `open`, or in the hook): draws a 256×256 PNG (white text, black outline, font size fitted automatically: as large as fits a 97 % × 94 % box with the outline counted in; one size for all lines, then shorter lines grow up to 1.25×), writes a hidden `.desktop` entry with that icon and points the window at it (X11 property `_KDE_NET_WM_DESKTOP_FILE`), so Plasma's panel shows the icon and treats the window as an application of its own (its own group). The text is the one of that moment: a later `/rename` shows on the next `open` or `new_page` of the session.

- **The Chrome logo is not part of the plugin.** It is read, when the icon is drawn, from the user's own Chrome installation (`/opt/google/chrome/product_logo_256.png`, then the `hicolor` icon theme); `CS_WINDOW_ICON_LOGO` points at another PNG, `none` draws a plain dark disc, which is also used when no logo is found.
- **Drawing** happens in the shared Chrome itself (an `OffscreenCanvas` in a hidden `about:blank` target, never in a web page) with the system's bold sans-serif font: no image library needed.
- **Files**: `~/.cache/chrome-shared/window-icons/chrome-shared-window-<port>-<key>.<hash>.png` (`CS_WINDOW_ICON_DIR`; the hash of the text is in the name, so the panel, which caches icons by path, sees a new file when another session takes over a window), `<key>.xid` (the X11 window found) and `~/.local/share/applications/chrome-shared-window-<port>-<key>.desktop` (`CS_APPLICATIONS_DIR`); `<key>` is the anchor id, or `w<Chrome window id>`. `chrome-shared-window close` removes them; leftovers (a window closed by hand, a browser restart, a session that died) are removed by the next `open` and, within a minute, by the download keeper (files whose window is no longer open in the browser, older than 2 minutes; all of them while Chrome is down; `CS_CLEANUP=0` turns that off).
- `chrome-shared-config` shows whether the icon is on and, if it would do nothing here, why.

**Where it works (EXPERIMENTAL detection).** The module checks: Linux, not a Wayland session (`XDG_SESSION_TYPE`, `WAYLAND_DISPLAY`), an X11 `DISPLAY`, `KDE` in `XDG_CURRENT_DESKTOP`, `xprop` and `kbuildsycoca6` or `kbuildsycoca5` on `PATH`. Anything else: one line `experimental.window_icon is on, but not supported here — <why>; nothing done`, the window opens as usual. The table is what is known today (test = checked on Plasma 5.27/X11, Chrome 152):

| System / desktop | Icon per window | How / why not | Source |
|---|---|---|---|
| KDE Plasma 5 on X11 | **yes** (this module) | own `.desktop` per window via `_KDE_NET_WM_DESKTOP_FILE`; an icon on the window itself (`_NET_WM_ICON`) loses against `google-chrome.desktop` | test |
| KDE Plasma 6 on X11 | probably | same panel library; `kbuildsycoca6` | not confirmed |
| KDE Plasma / GNOME / others on Wayland | no | only the app itself can set its windows' identity or icon (`xdg-toplevel-icon-v1`, KWin 6.7, would have to be done by Chrome) | https://wayland.app/protocols/xdg-toplevel-icon-v1 |
| GNOME on X11 | not implemented | GNOME matches a window to an app by `WM_CLASS` first, so a per-window hint like KDE's does not help | https://github.com/GNOME/gnome-shell/blob/main/src/shell-window-tracker.c |
| XFCE on X11 | not implemented | the window list probably shows `_NET_WM_ICON` | not confirmed |
| Windows | not implemented | documented per-window AppUserModelID and relaunch icon; not tried on Chrome's windows | https://learn.microsoft.com/en-us/windows/win32/shell/appids |
| macOS | no | the Dock has one icon per application; only the app changes it | https://developer.apple.com/documentation/appkit/nsdocktile |

## Window desktop (experimental)

Off by default; turned on in the config (user or project file, merged field by field like the rest: a project file that sets only `desktop` keeps `enabled` from the user file). Meant for keeping the browser windows of Claude sessions off the desktop you are working on: on Linux a new Chrome window always opens on the current desktop. **Independent of anchored windows and of the window icon.**

- **Every new window** (1.10.0), whoever opened it and however — `chrome-shared-window`, a program's script (CREK's batch), `new_page`, a raw CDP `Target.createTarget`, a link that opens a window, the user's own Ctrl+N — is moved by the download keeper, the plugin's resident process, which already watches every new tab: a tab in a window it has not seen yet means a new window. It reads the user file, and for a window with an anchor also the project file of the directory the anchor names. Windows open when the keeper connects are never moved. Off with `CS_WINDOW_WATCH=0`.
- **Anchored windows** (`window.mode` `shared` / `isolated`) are also moved on `chrome-shared-window open`, when that command opens the window. A window that was already open is left where it is.
- **Other windows**: after the session's `new_page`, the `PostToolUse` hook (`hooks/session-window`) moves the window when the new tab is its only page, i.e. the `new_page` opened a new window (in `window.mode` `off`: the session's `isolatedContext` window). A tab added to a window that was open already — the shared main window in particular — never moves that window.
- **Once**: a window is moved when it opens. Moved back by hand, it stays.
- **Cost of the hook**: with both experimental modules off it only reads the two config files and exits (about 30 ms) and never talks to the browser. On: about 0.2 s for a new window, under 0.1 s for a tab in a window that was open already (measured on Plasma 5.27). `open` with the move: about 0.6–0.9 s in all.

```json
{
  "version": 1,
  "chrome_shared_version": "1.9.0",
  "experimental": {
    "window_desktop": { "enabled": true, "desktop": 15 }
  }
}
```

or `"desktop": "last"` / `"last-1"` for the last / second to last desktop, whatever their number. In one project, a desktop by its name (only this field changes):

```json
{
  "version": 1,
  "chrome_shared_version": "1.9.0",
  "experimental": { "window_desktop": { "desktop": "Browser" } }
}
```

| Field (`experimental.window_desktop.…`) | Default | Meaning |
|---|---|---|
| `enabled` | `false` | turn the module on |
| `desktop` | — (required) | a number 1–100, **1 = the first desktop**, as the desktop switcher counts them (the X11 property counts from 0; the plugin converts); `"last"` — the last desktop, `"last-N"` — N before it (`"last-1"` the one before the last; N 1–99), counted from the number of desktops at the moment the window is moved; or a name as the desktop shows it (KDE: System Settings → Virtual Desktops), matched without regard to case. A name of digits only that no desktop has counts as a number (`"15"` finds the 15th desktop when none is named `15`); `last` / `last-N` win over a desktop that happens to be named so |
| `if_missing` | `stay` | when that desktop is not there (a number above the count, a name no desktop has, a `"last-N"` before the first desktop): `stay` — the window is left where it opens, with one warning that lists the desktops; `last` — the last desktop is used. Desktops are never created or removed |

**`last` and `last-N` on GNOME.** GNOME's dynamic workspaces (the default) always keep one empty workspace at the end and remove a workspace whose last window closes. So `"last"` is that empty workspace: every window sent there gets a workspace of its own, and GNOME adds a new empty one after it. `"last-1"` is the last workspace in use. On KDE and XFCE the count is fixed, so `"last"` is simply the last desktop (here 16) and stays the same until you add or remove desktops. **`if_missing: "last"` next to `"last"`**: it still has a use with a number or a name ("desktop 5 if it exists, else the last one", e.g. on GNOME, where desktop 5 may not exist yet); with `"last-N"` it only matters when N is larger than the number of desktops.

What it does: reads the desktops from the window manager (`xprop -root`: `_NET_SUPPORTED`, `_NET_NUMBER_OF_DESKTOPS`, `_NET_DESKTOP_NAMES`), finds the window's X11 window the same way as the window icon (the `[N]` or title of its tabs, among the windows of the browser's own process), asks the window manager to move it (a `_NET_WM_DESKTOP` client message, sent by `xdotool set_desktop_for_window` or `wmctrl -i -r … -t …`) and reads the window's desktop back: a window manager that ignored the request gives a warning, not a silent success. Your current desktop is never switched and the active window does not change (checked). The window does show on your desktop for a moment before it is moved (Chrome gives no way to open a window on another desktop): about 0.2–0.8 s. `chrome-shared-config` shows the setting, where each field comes from and which desktop it means right now.

**Where it works (EXPERIMENTAL).** The module checks: Linux, an X11 `DISPLAY` (also Xwayland: chrome-shared's Chrome runs as an X11 window with `--ozone-platform=x11`), `xprop`, `xdotool` or `wmctrl`, and a window manager that lists `_NET_WM_DESKTOP` in `_NET_SUPPORTED`. Anything else: one line `experimental.window_desktop is on, but not supported here — <why>; nothing done`. The table is what is known today (test = checked on Plasma 5.27/X11, Chrome 152):

| System / desktop | Moving another program's window | Desktop numbers | How / why not | Source |
|---|---|---|---|---|
| KDE Plasma on X11 | **yes** (this module) | fixed count, named (`Desktop 1`…, renamable), 1-based in the switcher, 0-based in X11 | EWMH client message (`xdotool`/`wmctrl`); setting the property with `xprop` does **not** move the window | test |
| KDE Plasma on Wayland | probably, for chrome-shared's Chrome (Xwayland) | as on X11 | KWin manages Xwayland windows with the same X11 code; native Wayland windows only through a KWin script (D-Bus `org.kde.kwin.Scripting`) — not implemented | not confirmed |
| GNOME on X11 | yes, by the standard | dynamic by default: the count changes, the last one is always empty; usually no names | Mutter handles `_NET_WM_DESKTOP` requests; a number past the count is ignored (here: a warning, or `if_missing: "last"`) | https://gitlab.gnome.org/GNOME/mutter/-/blob/main/src/x11/window-x11.c |
| GNOME on Wayland | probably, for chrome-shared's Chrome (Xwayland) | as on X11 | the same Mutter code serves Xwayland windows; native Wayland windows: no public interface (only a Shell extension) | not confirmed |
| XFCE (X11) | yes, by the standard | fixed count, named | xfwm4 is an EWMH window manager | not confirmed |
| Sway, Hyprland (Wayland) | not implemented | workspaces by name / number, created on demand | their Xwayland offers no EWMH desktops; their own IPC could do it (`swaymsg '[pid=…] move container to workspace …'`, `hyprctl dispatch movetoworkspacesilent …,pid:…`) | https://man.archlinux.org/man/sway.5.en , https://wiki.hypr.land/0.40.0/configuring/Dispatchers |
| Windows 10/11 | no | ordered, named (`Desktop 1`…), identified by GUID | `IVirtualDesktopManager::MoveWindowToDesktop` works only for the caller's own windows (others: `E_ACCESSDENIED`); the internal interface changes with Windows builds | https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nf-shobjidl_core-ivirtualdesktopmanager-movewindowtodesktop , https://devblogs.microsoft.com/oldnewthing/20201123-00/?p=104476 |
| macOS (Spaces) | no | per display, no names | no public interface; tools that do it (yabai) need System Integrity Protection partly off. The Dock can assign a whole application, not one window, to a desktop | https://github.com/asmvik/yabai/wiki/Disabling-System-Integrity-Protection |

## Commands

On `PATH` in Claude Code sessions (the plugin's `bin/`):

| Command | Purpose |
|---|---|
| `chrome-shared-window open [--shared\|--isolated] [--new]` | (anchors on) the session's anchored window (one per session; `--new` — a further one with its own anchor); prints the anchor id for agents |
| `chrome-shared-window tab --anchor ID --url URL` | a new tab in that window, in the background; prints `[N] \| URL` |
| `chrome-shared-window tabs --anchor ID` | the tabs of that window |
| `chrome-shared-window close-tab --anchor ID --tab N` | close tabs of that window (refuses others and the anchor) |
| `chrome-shared-window close --anchor ID [--keep N,M]` | close the window, the anchor last (it stays when tabs are kept) |
| `chrome-shared-window list [--all]` | the anchored windows of this session (`--all`: of every session) |
| `chrome-shared-config [init …]` | show the effective mode (`anchored session windows: ON/OFF`, the experimental window icon) and check the config (bringing a user file from an older version up to date first), or create a config file |
| `chrome-shared-download --tab N --dir DIR` | downloads of one window into a chosen directory |

`chrome-shared-window` exit codes: 0 done; 1 no browser or a browser error; 2 usage or config error; 3 no window with that anchor is open (closed, or the browser restarted — ask the session for a new anchor); 4 a tab was not in the window (nothing done to it). Every command takes `--json`.

## MCP server

Declared in `plugin.json` as `browser` — tools are available under the
`mcp__plugin_chrome-shared_browser__*` prefix. The underlying engine is
[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp).

### Engine updates (1.11.0)

The engine lives in `~/.cache/chrome-shared/engine/<version>/`, with `engine/current` pointing at
the one in use. At most every 6 hours (`CS_UPDATE_INTERVAL`, seconds) a session start asks the npm
registry for the latest version in the background. A newer one is installed next to the current
one, its start file is taken from `"bin"` in the package's `package.json` and linked as
`engine/<version>/entry`, and it must pass a smoke test (MCP `initialize` and `tools/list`, with
`--browserUrl` pointing nowhere, so the shared Chrome is never woken) before `engine/current` is
switched to it. It is used from the next start of the engine; the previous version stays on disk.

An engine that fails is removed and written to `~/.cache/chrome-shared/engine-failed`
(`<engine version> <plugin version> <reason>`); it is not downloaded again until the plugin is
updated or the file is 7 days old. Every step and every reason is in
`~/.cache/chrome-shared/update.log`.

To go back to the previous engine by hand (here from 1.17.0 to 1.12.0, with plugin 1.11.0):

```bash
cd ~/.cache/chrome-shared/engine && ls   # the versions on disk
ln -sfn 1.12.0 .current.rb && mv -Tf .current.rb current
echo "1.17.0 1.11.0 manual" > ~/.cache/chrome-shared/engine-failed   # hold 1.17.0 back for 7 days
```

The plugin version in that line must be the installed one (`claude plugin list`). Sessions pick
the old engine up at the next engine start (after idle shutdown, or when the mux daemon restarts).

## Skills

| Skill | Origin |
|---|---|
| `chrome-shared-default` | own — mandatory usage rules for the shared browser: a window per session (default), anchored windows for sessions and their agents (when on), file downloads |
| `chrome-devtools` | chrome-devtools-mcp (as-is) |
| `a11y-debugging` | chrome-devtools-mcp (as-is) |
| `chrome-devtools-cli` | chrome-devtools-mcp (as-is) |
| `debug-optimize-lcp` | chrome-devtools-mcp (as-is) |
| `memory-leak-debugging` | chrome-devtools-mcp (as-is) |
| `troubleshooting` | chrome-devtools-mcp (adapted for the shared-browser architecture) |

Skills marked "chrome-devtools-mcp" are copied from
[ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp)
(Apache License 2.0 — see `LICENSE`). This plugin is an independent personal project that
works with Claude Code; it is not affiliated with Google or Anthropic.

## Requirements

- **Linux** with `google-chrome-stable` and `node` (≥22)
- macOS and Windows are not supported (the wrapper uses Linux-specific tools:
  `setsid`, GNU `readlink`/`mv -Tf`/`find -newermt`, bash `/dev/tcp` probing)
- Only for the experimental modules: `xprop` (both), `kbuildsycoca5`/`6` (window icon, KDE),
  `xdotool` or `wmctrl` (window desktop)

## Install

```
/plugin marketplace add claudeholic/claudeholic-plugins
/plugin install chrome-shared@claudeholic-plugins
```

## Changelog

See [CHANGELOG.md](CHANGELOG.md).
