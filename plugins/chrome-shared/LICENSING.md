# Licensing

This plugin contains code under two licenses:

## GPL-3.0 (own code)

The following files are copyright Michal Dzwoniarski and licensed under
the GNU General Public License v3.0 — see `LICENSE-GPL-3.0`:

- `bin/chrome-shared-mcp`
- `bin/chrome-lazy-proxy.mjs`
- `bin/chrome-mux-server.mjs`
- `bin/chrome-mux-stub.mjs`
- `bin/chrome-shared-window`
- `bin/chrome-shared-config`
- `lib/`
- `hooks/`
- `assets/`
- `tests/`
- `extension/tab-numbers/`
- `skills/chrome-shared-default/`
- `README.md`
- `CHANGELOG.md`
- `.claude-plugin/plugin.json`

## Apache-2.0 (adapted skills)

The following skills are copied (some adapted) from
[ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp)
and remain under the Apache License 2.0 — see `LICENSE-APACHE-2.0`:

- `skills/a11y-debugging/`
- `skills/chrome-devtools/`
- `skills/chrome-devtools-cli/`
- `skills/debug-optimize-lcp/`
- `skills/memory-leak-debugging/`
- `skills/troubleshooting/` (adapted for the shared-browser architecture)
