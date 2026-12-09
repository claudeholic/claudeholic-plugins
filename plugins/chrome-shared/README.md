# chrome-shared

Shared Chrome automation for Claude Code — one browser, many sessions. Linux only.

## Features

- **Multi-session** — many Claude sessions on one Chrome, shared logged-in profile.
- **Anchored session windows** — each Claude session works in a window of its own, shared by all of its agents. The window's first tab, the *anchor*, records which session opened it (session id and name, Claude PID, working directory) and is how the session, its agents and the scripts find the window again — also after the engine restarts. `chrome-shared-window` opens the window behind the user's, puts tabs into it in the background, lists its tabs and closes only those. Agents get the anchor from the session that started them; one without an anchor asks for it instead of opening anything (a `SubagentStart` hook, context only — it blocks nothing, tells every subagent at its start that it is one, because a subagent cannot tell otherwise). Mode `shared` (default): the window is in the signed-in profile, but not the user's window. Mode `isolated`: a browser context of its own, without the user's logins — per project in a config file, or as an extra window when logins would cross. See the `chrome-shared-default` skill.
- **Lazy launch** — Chrome starts on the first browser-tool call, not at session start. Sessions that never touch the browser never start it.
- **Numbered tabs** — a bundled extension prefixes every tab title (http, https, file) with `[N]`, giving the user and Claude a shared language for pointing at tabs. Numbers are stable across navigation and reload, and never reused after a tab is closed.
- **MCP multiplexer** — one shared `chrome-devtools-mcp` engine for all sessions, lightweight stubs per session (~46 MB instead of ~140 MB), routing through a Unix socket and a mux daemon.
- **Idle shutdown** — the shared engine shuts down after a period with no `tools/call` (default 2 hours, configurable via `CS_ENGINE_IDLE_MS`). The next call starts it again transparently; tabs in Chrome survive engine restarts.
- **Low memory footprint** — no resident `npx` process, no Google telemetry watchdog, engine installed once into `~/.cache/chrome-shared` and started directly with `node`. A background job keeps the engine up to date.
- **Downloads without dialogs** — isolated windows never open the system "Save as" dialog that an agent cannot see. Chrome would show it there by default (CDP-created contexts ignore the profile's "don't ask" setting), so a small resident keeper (`chrome-download-keeper.mjs`, started by the MCP wrapper, one per user) holds a CDP connection and sets `Browser.setDownloadBehavior` on every such window: files go silently to `<XDG download dir>/chrome-shared/` (`CS_DOWNLOAD_DIR`). For a task-specific directory and a report of each finished file, `chrome-shared-download --tab N --dir DIR` takes over one window while it runs. See the `chrome-shared-default` skill.
- **Regular-browser behavior** — Chrome launches without automation markers (`navigator.webdriver = false`, no `--enable-automation`), avoiding CAPTCHA triggers on sites like LinkedIn or claude.ai. This does **not** solve or bypass CAPTCHAs — it merely avoids provoking them.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `CS_PROXY_PORT` | `9227` | Port for the lazy proxy |
| `CS_CHROME_PORT` | `9226` | Chrome CDP port |
| `CS_ENGINE_IDLE_MS` | `7200000` | Engine idle shutdown threshold (ms); `0` = never |
| `CS_TAB_NUMBERS` | `1` | Set to `0` to disable tab numbering |
| `CS_UPDATE_INTERVAL` | `21600` | Engine update check interval (seconds) |
| `CS_DOWNLOAD_DIR` | `<XDG download dir>/chrome-shared` | Where session windows save downloads (download keeper) |

### Config files

The window mode is set in `chrome-shared.config.json` (format: `assets/chrome-shared.schema.json`). Two files of the same format:

| File | Scope |
|---|---|
| `~/.claude/chrome-shared.config.json` (env `CS_USER_CONFIG` overrides the path) | the user's default for every project; written with the defaults and the plugin version on first use (`chrome-shared-window open` or `chrome-shared-config`) when there is no config at all |
| `chrome-shared.config.json` in the project (the nearest one walking up from the working directory, not the home directory itself) | one project, optional (never created automatically); wins over the user file field by field |

```json
{
  "$schema": "https://raw.githubusercontent.com/claudeholic/claudeholic-plugins/master/plugins/chrome-shared/assets/chrome-shared.schema.json",
  "version": 1,
  "chrome_shared_version": "1.8.0",
  "window": { "mode": "isolated" }
}
```

`version` is the format version, `chrome_shared_version` the plugin version the file was written for. `window.mode`: `shared` (default when no file sets it) or `isolated`. A command-line flag (`chrome-shared-window open --shared` / `--isolated`) wins over both files. `chrome-shared-config` shows the effective setting and checks both files; `chrome-shared-config init --user|--project [--mode shared|isolated]` creates one.

## Commands

On `PATH` in Claude Code sessions (the plugin's `bin/`):

| Command | Purpose |
|---|---|
| `chrome-shared-window open [--shared\|--isolated] [--new]` | the session's anchored window (one per session; `--new` — a further one with its own anchor); prints the anchor id for agents |
| `chrome-shared-window tab --anchor ID --url URL` | a new tab in that window, in the background; prints `[N] \| URL` |
| `chrome-shared-window tabs --anchor ID` | the tabs of that window |
| `chrome-shared-window close-tab --anchor ID --tab N` | close tabs of that window (refuses others and the anchor) |
| `chrome-shared-window close --anchor ID [--keep N,M]` | close the window, the anchor last (it stays when tabs are kept) |
| `chrome-shared-window list [--all]` | the anchored windows of this session (`--all`: of every session) |
| `chrome-shared-config [init …]` | show and check the config, or create a config file |
| `chrome-shared-download --tab N --dir DIR` | downloads of one window into a chosen directory |

## MCP server

Declared in `plugin.json` as `browser` — tools are available under the
`mcp__plugin_chrome-shared_browser__*` prefix. The underlying engine is
[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp).

## Skills

| Skill | Origin |
|---|---|
| `chrome-shared-default` | own — mandatory usage rules for the shared browser: anchored windows for sessions and their agents, file downloads |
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

## Install

```
/plugin marketplace add claudeholic/claudeholic-plugins
/plugin install chrome-shared@claudeholic-plugins
```
