---
name: chrome-shared-domyslnie
description: "MANDATORY before using any Chrome MCP. Usage rules for the shared Chrome MCP: one browser for all sessions; by default a window per session via isolatedContext; when the config turns anchors on, one anchored window per session shared by all its agents (agents without an anchor ask their session for one); windows that programs (plugins such as CREK) order with an anchor of their own, in any mode; file downloads. Some sites block Chrome launched with automation flags (CAPTCHA, anti-bot) — this plugin's browser avoids that. DO NOT use any other Chrome automation without reading this skill first."
---

# Chrome MCP — shared browser

**RULE: Before using ANY Chrome MCP tool, follow this skill.** Use ONLY the tools of this plugin's MCP server (prefix `mcp__plugin_chrome-shared_browser__*`, tool names like `list_pages`, `new_page`, `navigate_page`). Do not launch Chrome any other way.

## Availability check

Run `ToolSearch` with query `"select:mcp__plugin_chrome-shared_browser__list_pages"`.

**Tool loaded** → proceed with the usage rules below.

**Tool missing** → the chrome-shared plugin is not installed or not enabled. Tell the user to run:

> `/plugin marketplace add claudeholic/claudeholic-plugins`
> then `/plugin install chrome-shared@claudeholic-plugins` and restart Claude Code.

**STOP — do not fall back to any other Chrome automation.**

## Usage rules (shared browser)

All Claude sessions on this computer share ONE Chrome, started lazily by the plugin, and the
user works in it too. It is NOT the user's everyday Chrome: it has a profile of its own
(`~/.cache/chrome-devtools-mcp/chrome-shared-profile`), and its logins are the ones made in this
browser, not those of the user's everyday Chrome. There are two sets of rules; the
config (`chrome-shared.config.json`, `window.mode`) says which one applies.

### Which rules apply

- **Your task contains a line `chrome-shared anchor: <ID>`** → anchored windows are on for you,
  whatever the config says: follow "When anchors are on". (The window may be a program's — see
  "Windows of programs" below.)
- **Otherwise run `chrome-shared-config`** (in this plugin's `bin/`, on `PATH`; Bash) and read the
  line `anchored session windows: ON` / `OFF`:
  - **OFF** (`window.mode: off`, the default) → follow "When anchors are off". Nothing about
    anchors applies to you.
  - **ON** (`window.mode: shared` or `isolated`) → follow "When anchors are on".

  (With no config at all, `chrome-shared-config` first writes the user's config file with the
  defaults — anchors off. That is expected.)

### When anchors are off (default)

To keep sessions from interfering with each other:

1. **Default: open pages with `isolatedContext`.** On the first `new_page` of the session, pass `isolatedContext` set to a short stable name for this session (e.g. the project or task name, like `"mostownia-testy"`). Reuse the SAME name for every subsequent `new_page` in this session. Effect: the session gets its own separate Chrome window, and its pages group as tabs inside that window.
2. **Exception — logged-in sites.** An isolated context has a fresh cookie jar (like incognito): no saved logins. When the task needs the shared profile's saved logins (e.g. LinkedIn, claude.ai), open that page WITHOUT `isolatedContext` — it becomes a tab in the shared main window. Go back to the isolated context for everything else.
3. **Never kill or restart Chrome** because it is "already running" or "busy" — it is shared by other sessions on purpose. If tools misbehave, report the problem instead of killing the browser.
4. Only interact with pages you opened yourself (your `pageId`s), unless the user explicitly asks about another page.
5. **First `tools/call` may be slow.** The shared engine starts lazily and shuts down after idle periods. If a call takes longer than usual, the engine is waking up — wait, don't retry or report an error.

### When anchors are on

Every session works in **its own window, marked by an anchor tab**, and all agents of that session
work in that one window, each in tabs it opened itself.

- The **anchor** is the first tab of the window (`chrome-shared window <ID> — <session name>`).
  It records which session opened the window: session id, session name, Claude process PID and
  working directory. The anchor id (`<ID>`, e.g. `db71c497-1`) is how everybody finds the window
  again — the session, its agents, and the scripts.
- Tabs are opened and closed with **`chrome-shared-window`** (in this plugin's `bin/`, on `PATH`;
  run it with Bash). Everything else — reading, clicking, typing, navigating inside a tab — is done
  with the MCP browser tools, on the `pageId` of a tab you opened.
- **Never call `new_page` while anchors are on.** Without `isolatedContext` it puts the tab into the user's own window;
  with it, the window is tied to a name the engine forgets when it restarts after idling (the next
  `new_page` with the same name opens a new, empty window and the old one is orphaned).

#### First: do you have an anchor?

Before your first browser tool call and before any `chrome-shared-window` command, answer two
questions:

1. **Does your task contain a line `chrome-shared anchor: <ID>`?** Yes → you are an agent with an
   anchor: follow "If you are an agent", from step 3.
2. **No anchor — who gave you your task?**
   - **Another Claude session or agent** (you were started with the Agent/Task tool, a coordinator
     or a skill gave you a task prompt; you are not talking with the user directly; the plugin
     also tells every subagent at its start, when anchors are on: "chrome-shared: you are a subagent …")
     → you are an
     **agent without an anchor**: STOP at step 2 below. Do not run `chrome-shared-window open`,
     not even "just to see": `open` belongs to the main session, and an agent that runs it ends up
     in a window nobody gave it.
   - **The user, directly in this conversation** → you are the **main session**: follow "If you
     are the main session".

#### If you are an agent

1. Your anchor is the line `chrome-shared anchor: <ID>` in your task.
2. **No anchor → open nothing and ask for one.** Do not call any browser tool and do not run
   `chrome-shared-window` at all. Stop and send the session that started you this request, as
   your whole final answer (it reaches that session, which resumes you with the anchor — until
   then you are waiting):

   ```text
   CHROME-SHARED ANCHOR REQUEST: following the rules of the chrome-shared plugin, I need a window
   anchor before I use the shared browser, and my task gives none. Please run
   `chrome-shared-window open` and send me the line `chrome-shared anchor: <ID>`. I have opened
   nothing and I am waiting.
   ```

   If your task names another way to reach that session (e.g. a SendMessage recipient), send the
   same text that way and wait for the answer.
3. **Open a tab** in your window:

   ```bash
   chrome-shared-window tab --anchor <ID> --url https://example.com/
   ```

   It prints `[N] | URL` (one line per `--url`), the tab opened in the background, already loaded.
   An `error:` line means the page could not load; that tab is closed again — nothing to clean up.
   A local file (e.g. a PDF to show the user): `--file /abs/path`. A tab of a script's own, left
   blank: `--url about:blank` (no `[N]`; take its target id from `--json`).
4. **Get its `pageId`:** call `list_pages` and take the line whose title starts with `[N] ` — the
   number before the colon is the `pageId` (e.g. `44: [1324] Example Domain` → `pageId` 44). Pass
   that `pageId` explicitly to every tool call. When the script warned that the title has no `[N]`
   yet (a slow page), take the line with your URL, or run `chrome-shared-window tabs` again.
5. **Work only in tabs you opened yourself.** `list_pages` shows every tab of the browser — the
   user's, other sessions', other agents' of your session. Never use a `pageId` you did not get in
   step 4, and never rely on the `[selected]` page: the selection is one for the whole browser and
   moves when anyone opens or closes a tab (an agent once worked for 15 minutes in a stranger's
   signed-in tab that way). If a `pageId` stops working, open a new tab (step 3); do not pick
   another page from the list.
6. **Navigating inside your tab** (`navigate_page`, clicks) is fine — the tab stays in your window.
   Need another page at the same time? Open another tab (step 3).
7. **Close your tabs when you are done**, unless your task says to leave them open:

   ```bash
   chrome-shared-window close-tab --anchor <ID> --tab N --tab M
   ```

   `N` is the number from `[N]` in the tab title (the one `tab` printed), not the `pageId`. It
   refuses tabs outside your window and the anchor. In your final report, list the `[N]` of
   every tab you left open, and why.
8. `chrome-shared-window tabs --anchor <ID>` lists your window's tabs (`[N]`, URL, title) when you
   need to check what is open. Never close the anchor, other agents' tabs or the window (`close`).
9. `no window with anchor <ID> is open` (exit 3) → the window was closed or the browser restarted.
   Stop and send the request from step 2 again. Do not open a window yourself. **Exception — a
   program's window** (see "Windows of programs"): when your task gives you that program's own
   command to reopen its window, run it once and try again; only if that fails, send the request.

#### If you are the main session

1. **Open the window** before you or any agent needs the browser:

   ```bash
   chrome-shared-window open
   ```

   It prints `anchor: <ID>` and the mode (`shared` or `isolated`, from the config). Running it again
   returns the same window: one per session.
   The window opens behind the user's window and does not take the focus.
2. **Give every agent that may use the browser the anchor** in its prompt, as this exact line,
   together with the instruction to follow this skill:

   ```
   chrome-shared anchor: <ID>
   Use the browser only as the chrome-shared:chrome-shared-default skill says.
   ```

   **By default every agent gets the same anchor**: they all work in the one window, each in its
   own tabs. Do not give agents windows of their own "to keep them apart" — tabs keep them apart.
3. **Exception — a separate isolated window**, only when it is necessary, e.g. logins would cross:
   two accounts of the same site at once, a test that must run logged out or as another user, a
   site that must not see the logins of the chrome-shared profile.

   ```bash
   chrome-shared-window open --new --isolated
   ```

   It is a window with a new anchor of its own, in a browser context of its own (fresh cookie jar,
   no saved logins, like incognito). Give that anchor only to the agents of that part of the task.
   (`--new --shared` gives a further window in the chrome-shared profile, with its logins, for a project whose config
   says `isolated`.)
4. **Answer anchor requests.** An agent that ends with `CHROME-SHARED ANCHOR REQUEST` has opened
   nothing and is waiting: run `open` (or pick the anchor it should have) and resume that agent
   (SendMessage to it) with the line `chrome-shared anchor: <ID>`.
5. **You use the browser the same way** as an agent: `tab --anchor <ID>`, `list_pages`, your own
   `pageId`s, `close-tab`.
6. **At the end, clean up.** Decide whether anything must stay open — sometimes the task is to find
   pages and leave them open for the user. Check with `chrome-shared-window tabs --anchor <ID>`, then:

   ```bash
   chrome-shared-window close --anchor <ID>                 # everything, the anchor last
   chrome-shared-window close --anchor <ID> --keep 12,15    # keep [12] and [15] (the anchor stays too)
   ```

   Do this for every window of the session (`chrome-shared-window list` shows them), and tell the
   user which `[N]` you left open. Windows of other sessions (`list --all`, with their session
   name and directory) are not yours to close — tell the user about them instead.

### Windows of programs (plugins)

A program — a plugin such as CREK — may need windows of its own: one for every session (CREK's
work window, where its forms run), one per job (a scan). It does not build them itself: it
**orders** them from chrome-shared, and they get the same anchor tab as a session's window, with
the program's name and purpose on it:

```bash
chrome-shared-window open --owner crek --role work --scope browser --shared
chrome-shared-window open --owner crek --role scan --name 20261210-2130 --scope browser --isolated
```

- The id is fixed: `<owner>-<role>[-<name>]` (`crek-work`, `crek-scan-20261210-2130`; with
  `--scope session`, the default, `-s<8 characters of the session id>` is added). Ordering again
  returns the same window; after a browser restart the same order opens it anew under the same id.
- `--scope browser` — one window for every session (whoever orders it first opens it);
  `--scope session` — the ordering session's own.
- **Independent of `window.mode`**: it works with anchors off too. `window.mode` is only about
  a session's own window.
- The program hands its agents the usual line `chrome-shared anchor: <ID>`. For them nothing
  differs: tabs with `tab`, `close-tab`, the rules of "If you are an agent".
- `--url` / `--file` on `open` open tabs in the window at once; `close --if-empty` closes the
  window only when nothing but its anchor is left in it (otherwise it names what is there).
  `--front`: a window for the user to look at now (CREK's batch of postings) opens in front,
  focused; every other window opens behind the user's.
- An order never takes another owner's window: owners have their own ids. `list --all` shows
  every window with its owner (`list --all --owner crek`: CREK's only).
- Windows opened by CREK before it ordered them here (its pages `crek-work-anchor.html`,
  `crek-anchor.html?scan=…`) count as `crek-work` / `crek-scan-<name>` until they are closed.

**Foreign anchors** — a program that keeps anchor pages of its own (not ordered here) can be
declared in the config (`anchors.foreign`, below). Then `chrome-shared-window` finds its windows
(`<owner>-<id>`), lists them and opens tabs in them, and an agent given such an id works there as
in any anchored window. chrome-shared never opens or closes such a window (`close` refuses):
that stays with its owner.

### The config — chrome-shared.config.json

`window.mode` decides the rules (and the mode of the window `chrome-shared-window open` opens):

- `off` (the default) — no anchored windows: "When anchors are off" applies.
- `shared` — anchored windows in the chrome-shared profile (its own, separate from the user's
  everyday Chrome): the logins made in that profile (LinkedIn, claude.ai, …) work there. Not the
  shared main window.
- `isolated` — anchored windows in a browser context of their own: no logins and no cookies, not
  even those of the chrome-shared profile.

Two files of the same format: the user's default `~/.claude/chrome-shared.config.json` (written
with the defaults on first use, when there is no config at all) and the optional project file
`chrome-shared.config.json` (the nearest one above the working directory; never created
automatically), which wins field by field. `chrome-shared-config` shows the effective setting and
checks both files; `chrome-shared-config init --project --mode shared` creates a project file that
turns anchors on. Example:

```json
{
  "$schema": "https://raw.githubusercontent.com/claudeholic/claudeholic-plugins/master/plugins/chrome-shared/assets/chrome-shared.schema.json",
  "version": 1,
  "chrome_shared_version": "1.8.1",
  "window": { "mode": "shared" }
}
```

With anchors off, `chrome-shared-window open` refuses (exit 2) unless given `--shared` /
`--isolated` (a program's window, `open --owner`, is never refused). A file with errors stops
`open` (exit 2) with the reason — fix it, or pass `--shared` / `--isolated` for this once.

Foreign anchors (another program's own anchor pages) are declared in `anchors.foreign`; the lists
of the user file and the project file add up:

```json
{
  "anchors": {
    "foreign": [
      { "owner": "myapp", "url_contains": "myapp-anchor.html", "id_param": "win" }
    ]
  }
}
```

A tab whose URL contains `myapp-anchor.html` is then the anchor of a window of `myapp`, with the
id `myapp-<value of ?win=>` (without `id_param`: one window, id `myapp`).

**Desktop and icon of every window** (`experimental.window_desktop`, `experimental.window_icon`,
off by default). Since 1.10.0 the plugin itself watches the browser for new windows (its download
keeper): every new window — whoever opened it, with `chrome-shared-window`, `new_page`, a program's
script or the user's Ctrl+N — goes to the configured desktop, and a window with an anchor gets its
icon (a program's window shows the program's name). Nothing to do for you: do not move windows
yourself, and do not open windows another way to get them there.

### Always

- **Never kill or restart Chrome** because it is "already running" or "busy" — other sessions and
  the user use it. If tools misbehave, report the problem instead.
- Do not touch tabs or windows you did not open, unless the user explicitly asks about one.
- **The first call may be slow.** The shared engine starts lazily and sleeps after idle periods;
  `chrome-shared-window` wakes the browser itself if needed. Wait, don't retry or report an error.

## Downloading files

**Download through the browser, the way a person would: click the site's own
download button or link. The file Chrome saves IS the result.** This browser
exists so that sites see a real user with real logins and cookies. Do not take
the file's URL from the network log or the page and fetch it outside the
browser (`curl`, `wget`, a script): where the site checks the session, cookies
or the browser itself, that breaks or gets blocked.

**Session windows never show the "Save as" dialog.** In an isolated window
(an `isolatedContext` window, or an anchored `isolated` one) Chrome would by
default open the system "Save as" dialog on the user's screen — you cannot see or operate it, and it blocks the user. The plugin's
download keeper (`chrome-download-keeper.mjs`, started with the MCP server)
prevents that: every download in an isolated window is saved silently to
`<user's download dir>/chrome-shared/` (e.g. `~/Pobrane/chrome-shared/` or
`~/Downloads/chrome-shared/`; `CS_DOWNLOAD_DIR` overrides it) under the name the
site gives — an existing file of that name there is overwritten. The shared
profile (the shared main window, or an anchored window in mode `shared`) saves
to the user's normal download folder without a dialog, like the user's own
downloads.

For a file you need, still **arm the download** (below): you get your own
directory and the exact path of the finished file, instead of looking for it
in a shared folder.

**Data you collected yourself is not a download.** Do not save the results of
`evaluate_script` by building a `Blob` and clicking an `<a download>` link in
the page — return the data from the script and write the file with your own
tools.

### Arm, click, collect

`chrome-shared-download` (in this plugin's `bin/`, on `PATH`) makes Chrome
save the downloads of one window straight into a directory you choose — no
dialog, nothing left in the user's downloads folder (CDP
`Browser.setDownloadBehavior`, for that window's browser context only).

1. Find the tab number: the `[N]` at the start of your page's title in
   `list_pages`.
2. Start the command **in the background** (Bash `run_in_background: true`)
   and wait until its output shows `READY`:

   ```bash
   chrome-shared-download --tab N --dir /abs/target/dir --count K --timeout 300
   ```

   `--count` = how many downloads you are about to click (default 1),
   `--timeout` = seconds without any download activity before it gives up
   (default 300). Arm once for a whole batch.
3. Click the site's download button(s) with the browser tools as usual.
4. The command prints `BEGIN <name> <url>` when a download starts and
   `DONE <absolute path> <bytes>` when the file is complete, and exits after
   `K` files. Use the paths from the `DONE` lines.

Rules:

- **The override lives only while the command runs.** After it exits, the
  window is back to the keeper's directory (`<download dir>/chrome-shared/`).
  Re-arm before every further download you want in your own directory.
- No `BEGIN` after a click → the click did not start a download (wrong
  button, the site is still preparing the file, a site popup). Look at the
  page; do not fetch the file another way.
- `TIMEOUT` → nothing arrived in time; check the page and re-arm.
- Chrome may still show its download bubble for a moment — that's expected.
  A permission prompt "download multiple files" is Chrome's own bar, not a
  system dialog; if downloads stop after the first one, ask the user to allow
  it.
- A file of the same name in the target directory is overwritten. Use a fresh
  directory per task.
- `READY context=default` plus a `WARNING`: your tab is in the chrome-shared profile
  (the shared main window, or an anchored `shared` window), so while the
  command runs, downloads the user starts in this browser go to your directory
  too. Keep that time short; when a download does not need the logins of the
  chrome-shared profile, an isolated context avoids this.
- In the network log the file request shows as `net::ERR_ABORTED`. That
  means "handed over to the download manager", NOT "failed". Do not download
  again.
- Do not check Chrome's `History` database to tell whether a download
  happened: Chrome keeps it in memory and the file on disk lags hours behind.

If the user still reports a "Save as" dialog from the shared browser (the
keeper not running — check `~/.cache/chrome-devtools-mcp/chrome-shared.log`
for `[download-keeper`), tell them which file it is for and let them decide
(save or cancel). Do not click again; arm with `chrome-shared-download`.

## Tabs numbered for the user

The browser numbers its own tabs. A bundled extension prefixes every ordinary
tab title with `[N] `, e.g. `[7] Oferta pracy — justjoin.it`. The user sees
these numbers in the tab strip, so they are the shared language for pointing at
a tab.

**`[N]` is NOT an MCP `pageId`.** They are two unrelated numbering systems:

| | assigned by | scope | visible to user |
|---|---|---|---|
| `[N]` in the title | the browser extension | one per tab, whole browser | yes |
| `pageId` | the MCP engine | one counter for all sessions and agents | no |

When the user says "tab [7]", "karta [7]" or similar:

1. Call `list_pages`.
2. Find the page whose **title starts with `[7] `**.
3. Use THAT page's `pageId` for the operation.

Never assume `[7]` means `pageId` 7 — they almost never match. If no page
carries that prefix, say so instead of guessing at a similar-looking tab.

Numbers are stable: they survive navigation and reload, and are not reused
after a tab is closed. So a number the user mentions keeps pointing at the same
tab for as long as it is open.

Every tab is numbered from one shared counter — the user's own tabs, and the
pages you open, including those in isolated windows. So you can also point
the user at your own work: "I opened it as tab [12]".
