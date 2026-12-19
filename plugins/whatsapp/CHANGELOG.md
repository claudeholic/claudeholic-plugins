# Changelog

## 0.2.1 - 2026-12-19

- Skill: with `ai_signature` unset, Claude Code leaves the literal placeholder in the skill text; the text
  now states that this means the default signature `Claude` (no `whatsapp-ctl signature` call needed).
- `migrate-store` no longer writes the old bridge's environment (it can contain tokens) to `ctl.log`; plugin
  logs (`ctl.log` and other files written through the plugin's log helper, `bridge.log`) are created with
  mode 0600.
- `migrate-store`: no automatic rollback to the old store when the new bridge exited after using the copy
  (copied `whatsapp.db` changed, or a WhatsApp connection in the bridge log); after success it lists
  standalone `whatsapp-mcp-server` processes that still read the old store.
- Engine readiness: a `whatsapp.db` without a linked device counts as "not paired" (read errors do not).
- `whatsapp-ctl status` counts only engines of its own daemons; `pair` keeps the QR files of a bridge that
  is already waiting for the scan; the "not ready" message points to the skill's setup steps.
- README: testing a copy of the plugin with its own state directories.

## 0.2.0 - 2026-12-19

- New tool `search_address_book` (and `whatsapp-ctl find-contact`): recipient lookup in the phone's address
  book, separated from WhatsApp profile names; `@lid` merged with phone numbers; diacritics-insensitive.
- Plugin option `ai_signature` (userConfig, default `Claude`); skill rules for sending: signature line,
  introduction in the first message, recipient only from the address book, decision table, `@lid`.
- `whatsapp-ctl migrate-store`: move a bridge started by hand into the plugin data directory and switch to
  managed mode without re-pairing (SQLite backup API, integrity check, automatic rollback before the new
  bridge starts).
- Version handover: the most recently started session defines the current version; a daemon of another
  version yields as soon as no call is in progress, also when the new session has not called a tool yet;
  going back to an older version works (also to 0.1.x).
- Engine ends on SIGTERM at once (upstream handler replaced); the daemon closes its stdin before SIGTERM -
  no more 5 s SIGKILL on every engine sleep.
- `whatsapp-ctl reload` waits for calls in progress (`--force` for the old behaviour); `status` shows the
  signature, the current version and daemon versions.
- Tool-list cache keyed by version + checksum of the bundled list.

## 0.1.0 - 2026-12-19

- First version: WhatsApp MCP server (fork commit d86b98b) behind a shared multiplexer (one engine for all
  sessions), external or plugin-managed bridge, `whatsapp-ctl` (setup, pair, status, start, stop, reload,
  logs), skill for agents.
