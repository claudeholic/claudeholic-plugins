# linkedin-mcp

Unofficial Claude Code plugin that adds the LinkedIn MCP server to Claude Code with one install.

> **Unofficial wrapper.** The MCP server itself is
> [mcp-server-linkedin](https://github.com/stickerdaniel/linkedin-mcp-server) by **Daniel Sticker**,
> licensed under the **Apache License 2.0**. This plugin only declares that server (pinned version,
> started via `uvx`); it bundles none of its code. This plugin is not affiliated with, authorized or
> endorsed by the server's author, LinkedIn Corporation or Microsoft. "LinkedIn" is a trademark of
> LinkedIn Corporation, used here only to identify the service.

## What you get

The MCP server `linkedin`, with tools available under the `mcp__plugin_linkedin-mcp_linkedin__*`
prefix: read person and company profiles, your own profile, feed and posts; search people,
companies, jobs and posts; job details and saved jobs; read the messaging inbox and conversations;
send messages and connection requests (write actions — use them deliberately). See the
[upstream README](https://github.com/stickerdaniel/linkedin-mcp-server#readme) for the full tool list.

Pinned server version: **mcp-server-linkedin 4.23.3** (tested). Upstream recommends `@latest`;
this plugin pins a version on purpose and is bumped after testing.

## Skill: linkedin-limits

The plugin also ships the skill `linkedin-mcp:linkedin-limits`, so that every session knows up
front what the LinkedIn tools **cannot** do and does not give up on a task because of it:

- `send_message` sends **text only**, addressed by profile, not by thread — a file (CV, PDF), a
  reply inside a given thread or InMail, and multi-paragraph text go through the browser;
- `get_conversation` returns the conversation list plus, in a long thread, often only its
  beginning; `get_inbox`, `search_conversations` and `get_conversation` by name click
  conversation rows, which LinkedIn marks as read;
- `connect_with_person` reports `pending` for an invitation already waiting and accepts an
  incoming one;
- nothing in the tools downloads attachments, and (in 4.23.3) there is no Easy Apply.

For each of these the skill gives the alternative in the shared browser of the
[chrome-shared](../chrome-shared) plugin (its signed-in profile), including a step-by-step way to
attach a file to a LinkedIn message: the file is put into the message window's file field over
the Chrome DevTools Protocol (`DOM.setFileInputFiles`, script
`skills/linkedin-limits/scripts/cdp-set-file.mjs`, which only sets the file and never sends),
the preview is checked, and the sent message is confirmed on the page. The browser part needs
chrome-shared (Linux only) and Node.js 22 or newer.

## Requirements

- **[uv](https://docs.astral.sh/uv/getting-started/installation/)** (`uvx` must be on `PATH`) and
  **Python >= 3.12.4, < 3.15** (uv can download a matching Python itself if none is installed). The first start downloads the Python dependencies; the plugin sets
  `UV_HTTP_TIMEOUT=300` for slow connections.
- **A LinkedIn account.** The server reads LinkedIn through your own logged-in browser session,
  driven by a Patchright-managed Chromium (downloaded on first use to
  `~/.linkedin-mcp/patchright-browsers/`). The session is stored in `~/.linkedin-mcp/profile/`.
  On the first tool call that needs it, the server tries to import a live LinkedIn session from a
  locally signed-in Chromium-based browser (Chrome, Chromium, Brave, Edge, …); if none is usable,
  it opens a login window where you sign in yourself. You can also prepare the session up front:

  ```
  uvx mcp-server-linkedin@4.23.3 --login                 # sign in in a browser window
  uvx mcp-server-linkedin@4.23.3 --import-from-browser   # reuse a session from your browser
  ```

  LinkedIn may ask for a CAPTCHA or a confirmation in its mobile app during login.

## Install

```
/plugin marketplace add claudeholic/claudeholic-plugins
/plugin install linkedin-mcp@claudeholic-plugins
```

Restart Claude Code after installing.

**Already have this server configured manually?** If your `~/.claude.json` (or a project
`.mcp.json`) has its own entry running `mcp-server-linkedin`, remove that entry after installing
the plugin (e.g. `claude mcp remove <name>`) — otherwise the same tools are registered twice.

## Risk warning

Automated access to LinkedIn may violate the
[LinkedIn User Agreement](https://www.linkedin.com/legal/user-agreement). LinkedIn actively
detects unusual activity and may log you out, require verification, restrict or ban your
account. Use it at your own risk: keep volume low, avoid bulk searches and rapid sequences of
calls, and stop when LinkedIn shows a login page, CAPTCHA or warning.

## License

- The plugin wrapper files (`.claude-plugin/plugin.json`, `README.md`, `skills/`) are licensed under the
  Apache License 2.0, copyright Michal Dzwoniarski.
- `LICENSE` and `NOTICE` are the unmodified files from the upstream project
  [stickerdaniel/linkedin-mcp-server](https://github.com/stickerdaniel/linkedin-mcp-server)
  (Copyright 2025 Daniel Sticker, Apache License 2.0). The server, downloaded by `uvx` from PyPI,
  is distributed under those terms.
