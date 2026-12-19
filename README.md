# Claudeholic Plugins

A personal collection of stable plugins that work with [Claude Code](https://code.claude.com/docs). Linux only.

## Installation

```
/plugin marketplace add claudeholic/claudeholic-plugins
```

Then browse and install plugins:

```
/plugin
```

## Available plugins

- **[chrome-shared](plugins/chrome-shared/)** — shared Chrome automation for Claude Code. Multi-session (one browser, many sessions), a window per session (optionally one anchored window per session shared by all its agents, set per user or project in `chrome-shared.config.json`; plugins such as CREK order anchored windows of their own), lazy launch, multiplexed engine, numbered tabs, no automation markers (no CAPTCHA triggers), lower RAM usage. Linux only.
- **[linkedin-mcp](plugins/linkedin-mcp/)** — unofficial wrapper for the [LinkedIn MCP server](https://github.com/stickerdaniel/linkedin-mcp-server) by Daniel Sticker (Apache-2.0), pinned and started via `uvx`. Profiles, companies, jobs, posts and messages through your own LinkedIn session. Automation may violate LinkedIn's terms — see the plugin README.
- **[crek](plugins/crek/)** — job hunt pipeline for the IT job market in Poland, in Polish and English. Scans job boards, scores postings against your CV, tailors a CV per posting, fills application forms in a real browser and tracks every application in its own database. Uses chrome-shared for the browser — see the plugin README.
- **[whatsapp](plugins/whatsapp/)** — WhatsApp tools for Claude Code: read chats, find recipients in the phone's address book, send messages signed by the AI, create groups. One shared server process for all sessions and a single background WhatsApp bridge managed by the plugin (based on [verygoodplugins/whatsapp-mcp](https://github.com/verygoodplugins/whatsapp-mcp), MIT); setup and pairing through the bundled skill. Unofficial, not affiliated with WhatsApp — see the plugin README.

## License

Each plugin has its own license — see the plugin directory for details.
