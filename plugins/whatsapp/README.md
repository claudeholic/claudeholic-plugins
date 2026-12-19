# WhatsApp plugin for Claude Code (shared server)

The WhatsApp MCP server ([verygoodplugins/whatsapp-mcp](https://github.com/verygoodplugins/whatsapp-mcp),
fork `claudeholic/whatsapp-mcp`, branch `feat/group-participants-contact-name-resolution`, commit `d86b98b`
plus two local commits, see "Source") packaged so that any number of Claude Code sessions share **one**
server process, no process outlives its session, and nothing heavy starts until a WhatsApp tool is used.

Tools (the 14 of the original server plus three): search_address_book, create_group,
add_group_participants (added by the plugin, see below), search_contacts, get_contact, list_messages,
list_chats, get_chat, get_direct_chat_by_contact, get_contact_chats, get_last_interaction,
get_message_context, send_message, send_reaction, send_file, send_audio_message, download_media - visible
as `mcp__plugin_whatsapp_whatsapp__<tool>`.

## Sending on the user's behalf

- `search_address_book(query)` (`lib/address_book.py`, also `whatsapp-ctl find-contact NAME`): recipient
  lookup in the phone's address book (whatsmeow_contacts.full_name/first_name), separated from
  self-chosen WhatsApp profile names (push_name, business_name). Groups: `in_address_book`,
  `profile_name_only`, `saved_under_other_name`; `@lid` entries are merged with the phone-number entry
  through whatsmeow_lid_map; case- and diacritics-insensitive; read-only (`mode=ro`).
- AI signature: plugin option `ai_signature` (`userConfig`, default `Claude`; change with
  `/plugin configure whatsapp@<marketplace>`, `/config`, or `claude plugin configure ... --values-stdin`;
  stored by Claude Code in `pluginConfigs` of settings.json). Reaches the skill text
  (`${user_config.ai_signature}`) and the MCP server env (`WAPLUGIN_SIGNATURE`), which the session wrapper
  records in `~/.cache/whatsapp-plugin/signature` for the shared engine and `whatsapp-ctl signature`.
  Claude Code substitutes the skill placeholder only for a saved value (the default is applied only to the
  MCP env), so with the setting unset the skill shows the literal placeholder; its text says that this
  means `Claude`. The recorded file is shared by all sessions: the last started session wins.
- The skill `skills/whatsapp/SKILL.md` holds the rules: signature line in every message, introduction in
  the first message to a person, recipient only from the address book, decision table, `@lid` is not a
  number, ask when in doubt.

## Groups (0.3.0)

- `create_group(name, participants)` and `add_group_participants(group_jid, participants)`
  (`lib/groups.py`, registered by `lib/engine_main.py`) call the bridge endpoints `POST /api/create-group`
  and `POST /api/group-add-participants` (`bridge/groups.go`, whatsmeow `CreateGroup` /
  `UpdateGroupParticipants`), behind the same bearer token + Host allow-list as the other endpoints.
- Participants: phone numbers with country code (`+`, spaces, dashes, dots, parentheses are ignored),
  `<number>@s.whatsapp.net` or `<id>@lid`. The bridge validates all entries, drops duplicates and the
  account's own number (WhatsApp adds the creator), checks the numbers with WhatsApp (`IsOnWhatsApp`) and
  creates/changes nothing when any entry is invalid (400) or not registered (422). Group name: at most 25
  characters (limit documented by whatsmeow). `add_group_participants` reads the group first (404/403
  answers become readable errors) and skips people already in it.
- Answer: `group_jid`, `added`, `not_added` (WhatsApp's per-participant `error_code`, `add_request` when
  WhatsApp returned an invitation code - the plugin sends no invitations), `skipped`. A new group is also
  written to `messages.db` (`chats`), so `list_chats` / `send_message` see it at once.
- A WhatsApp request gets 45 s (below the REST server's 60 s write timeout); on a timeout the answer says
  that the group MAY have been created, so that the agent checks instead of retrying.
- The skill applies the sending rules: only on the user's explicit instruction, participants only from
  the address book, confirmation of the numbered participant list before every call.
- Bridges built by 0.2.x lack the endpoints. Since 0.3.1 the plugin switches a bridge it manages to the
  new binary by itself (next section); until then the tools say what is happening. An external bridge has
  to be rebuilt by its owner from this `bridge/`.

## Bridge updates (0.3.1)

A plugin update can bring new bridge sources, but the running bridge keeps its old binary. The bridge
binary lives in `${CLAUDE_PLUGIN_DATA}/bridge-bin/<checksum of bridge/*.go, go.mod, go.sum>/`; a bridge
process running any other binary is outdated (`whatsapp-ctl status`: `bridge binary OUTDATED`).

- Automatic (managed bridge, `ensure-bridge` at every session and engine start, detached): only the
  plugin version of the most recently started session acts (`current.json`; an older session still open
  never downgrades the bridge), only for a paired bridge connected to WhatsApp. It builds the binary in
  the background (`nice 10`, one build at a time: `bridge-build.lock`), waits until the bridge has had no
  REST connection for 5 s (up to 5 min, otherwise it tries again at the next session start), then
  switches. `BRIDGE_AUTO_UPGRADE=no` in `config.env` turns it off.
- `whatsapp-ctl upgrade-bridge`: the same at once, for the user (one command; prints missing build tools).
- `BRIDGE_BIN` in `config.env` always names a binary that has worked (0.3.2): every plain start (session
  start, engine start, `whatsapp-ctl start`) uses it. A new binary is started only as a trial
  (`try_binary`) and written to `config.env` after a process of it has opened the REST port; otherwise it
  is stopped and the previous binary is started again. This holds for all paths that start a new binary:
  the switch of a running bridge, a stopped bridge started with an already built new binary (session
  start after a reboot), `upgrade-bridge` and `setup`.
- The switch of a running bridge: marker `~/.cache/whatsapp-plugin/bridge-restart` (engines >= 0.3.1 hold
  bridge calls until the switch is over and repeat a call refused at connect - nothing was sent), SIGTERM
  to the old bridge and wait for its exit (never two bridges on one store), trial start of the new one,
  wait up to 120 s for its REST port. Same store, no re-pairing.
- After a failed trial, if the previous binary comes up, the automatic upgrade does not retry that new
  binary (`bridge-switch-failed`; every try interrupts WhatsApp for all sessions). If the previous one
  fails too (e.g. no network), nothing is marked and the next session start tries again.
- `whatsapp-ctl upgrade-bridge` ends with 0 only when the bridge runs the new binary and answers
  `/api/health` (HTTP 200).
- State: `~/.cache/whatsapp-plugin/bridge-upgrade.json` (shown by `status`), lock `bridge-upgrade.lock`
  (held while an upgrade runs; the group tools use it to say "being updated, wait").
- Stopping a bridge (`stop`, switch, rollback) waits until every thread of the process has exited, its
  REST port is closed and `bridge.lock` is free (0.3.3); only then the next binary is started. A start that
  finds the port or the lock taken counts as "another process started the bridge" only when a bridge
  process really runs; otherwise it waits, and if no bridge runs in the end the previous binary is started.
- `whatsapp-ctl stop` waits for the bridge to exit (up to 30 s). Before 0.3.1 it returned at once, and a
  `start` right after it saw the still open port of the exiting bridge, said "running" and left no bridge.
- Version hand-over: the first call of a new tool right after an update could reach the previous
  version's daemon and get `Unknown tool: X`. The stub now repeats such a call (only for a tool on its
  own tool list; nothing was executed) for up to ~40 s, until the new daemon answers.

## Supported systems

| System | Status |
|---|---|
| Linux (Debian 12 tested) | supported, tested with probes |
| WSL 2 (Ubuntu/Debian) with `claude` run in the WSL terminal | intended to work (same Linux code); not run on WSL |
| Claude Desktop app, WSL session | no - Claude Code docs: plugins are not available in Desktop WSL sessions |
| macOS | not tested; the code avoids Linux-only tools except `/proc` (status/detection only) |
| native Windows | not supported (Unix sockets, fcntl, setsid, bash wrapper) |

## Processes (roles)

| Role | Process | How many | Started by | Ends |
|---|---|---|---|---|
| Session stub (the "MCP server" Claude Code sees) | `python3 bin/mux_stub.py` (via `bin/whatsapp-mcp`, which `exec`s it) | 1 per session, ~12 MB | Claude Code | stdin EOF, SIGINT/SIGTERM/SIGHUP, or parent change (checked every 30 s) |
| Mux daemon | `python3 bin/mux_daemon.py` | 1 per user | first stub that needs work (with the command of the CURRENT version, see "Versions") | 10 min without stubs while the engine sleeps; yields to the current plugin version as soon as no call is in progress; `whatsapp-ctl reload` |
| Engine | `<venv>/bin/python lib/engine_main.py` (original `server/main.py`, run in-process) | 1 per user, ~64 MB | daemon, on the first real request (`tools/call`) | after 2 h without tool calls (`MUX_ENGINE_IDLE_MS`), stdin EOF, or SIGTERM (immediately - upstream's handler that ignored SIGTERM is replaced) |
| Bridge (resource, permanent) | `whatsapp-bridge` (Go) | 1 per user | **external mode:** whoever ran it before (the plugin never starts/stops it); **managed mode:** `whatsapp-ctl` (from the session wrapper and from the engine launcher, singleton by flock inherited by the bridge) | never with a session; `whatsapp-ctl stop` on the user's request; restarted with a new binary after a plugin update (see "Bridge updates") |

## Versions (0.2.0 and later)

- Every stub writes `~/.cache/whatsapp-plugin/current.json` (version, start time, daemon command) when it
  starts and pokes a running daemon (`mux/hello` with `announce`, never starts anything). The **most
  recently started session** defines the current version - after an update *or* after going back to an
  older version (`/reload-plugins` or a new session).
- A daemon of another version yields as soon as no call is in progress (no more waiting up to 2 h for the
  engine to sleep); a call in flight is finished first. The next call starts the daemon from
  `current.json`, so a session that was not reloaded also gets the current version.
- Stubs older than 0.2.0 do not write `current.json`; the daemon reads their start time through
  `SO_PEERCRED` + `/proc` (Linux), so going back to 0.1.x works too (the 0.2.0 daemon serves the first call
  and yields). A running **0.1.x daemon** cannot yield early (its code waits for the engine to sleep):
  after updating from 0.1.x run `whatsapp-ctl reload` once.
- `whatsapp-ctl reload` asks a >= 0.2.0 daemon to exit when idle (`mux/yield`), `--force` = SIGTERM.
- The tool-list cache key is `<version>-<cksum of server/mcp-lists.json>`.

Startup without tool use answers `server/discover`, `initialize`, `ping` and the four `*/list` methods
from caches seeded from `server/mcp-lists.json` - the daemon and the engine are not started.

`lib/engine_launcher.py` is the engine command the daemon runs: it reads `config.env` at every engine
start and `exec`s the venv interpreter (no resident launcher). Before setup it serves the same tool list
and answers every call with setup instructions; once setup/pairing is complete it exits after one call, so
the next call gets the real engine.

| What died | What happens |
|---|---|
| engine | in-flight requests get an error, the next request starts a new engine |
| daemon | stubs return an error for in-flight requests; the next request starts a new daemon; the engine gets EOF and exits (tested) |
| session (killed) | stub sees EOF (or parent change within 30 s) and exits |
| managed bridge | the next session start or engine start launches it again; reading tools keep working from SQLite meanwhile |
| external bridge | sending fails until its owner restarts it; the plugin only reports it (`whatsapp-ctl status`) |

## Variant and data

Variant A of the skill (stub + daemon + engine over stdio): the engine is stateless between calls (SQLite
reads + bridge REST), does not use roots/sampling/elicitation. The bridge is a **permanent** resource (it
receives messages in the background), so it is never put to sleep.

| What | Where | Why |
|---|---|---|
| plugin code | `${CLAUDE_PLUGIN_ROOT}` | read-only, changes with every version |
| engine venv, built bridge binaries | `${CLAUDE_PLUGIN_DATA}/venv`, `${CLAUDE_PLUGIN_DATA}/bridge-bin/<hash>/` | recreatable; removed by `claude plugin uninstall` |
| config.env, managed bridge store (paired session, message history, media) | `~/.local/share/whatsapp-plugin/` (store: `bridge/store`) | cannot be recreated - survives uninstall on purpose (`${CLAUDE_PLUGIN_DATA}` is deleted by `claude plugin uninstall` unless `--keep-data`) |
| socket, locks, caches, logs (1 MB rotation; bridge log 10 MB copy-truncate) | `~/.cache/whatsapp-plugin/` | shared by all sessions and versions |

External mode (a bridge already running on the computer): `whatsapp-ctl setup` finds it through `/proc`
(process named `whatsapp-bridge*`, store = its working directory + `/store`) and only reads its databases
and calls its REST API with the token from `<store>/.bridge-token`.

Moving such a bridge under the plugin (managed mode, no re-pairing): `whatsapp-ctl migrate-store <store>
--dry-run`, then `--yes`. It copies media and other files while the old bridge runs, stops the old bridge
(SIGTERM, waits for exit), copies `messages.db` and `whatsapp.db` with the SQLite online backup API (as
`sqlite3 .backup`; the system `sqlite3` CLI is not needed), checks `integrity_check` and row counts,
switches `config.env` to `MODE=managed` (old config kept), starts the plugin's bridge on the copy (point of
no return) and restarts the mux daemon. A failure before the new bridge runs rolls back automatically
(config restored, old bridge restarted with its binary, arguments, directory and log). If the new bridge
exits before opening its port but after using the copy (copied `whatsapp.db` changed or a WhatsApp
connection in its log - the bridge connects before it opens the port), there is no automatic rollback:
the old keys may be outdated. The old bridge's environment is kept in memory for the rollback only, never
logged. After success it lists standalone `whatsapp-mcp-server` processes still running (sessions from
before the plugin, reading the old store). The old store is only read; afterwards it is an outdated copy
that must not be used by a bridge again.

## Setup and pairing

See `skills/whatsapp/SKILL.md` (the agent follows it). In short:
`whatsapp-ctl setup --plugin-data "${CLAUDE_PLUGIN_DATA}"`, then for a new bridge `whatsapp-ctl pair`.
Needs `python3`; `uv` (or Python 3.11-3.13 with venv; the pinned pydantic-core 2.33.0 has no wheels for
3.14, so setup asks uv for `>=3.11,<3.14`); for a new bridge also Go >= 1.21, gcc and the C library
headers (`libc6-dev` on Debian/Ubuntu).

## Testing a copy of the plugin

A session started with `--plugin-dir <copy>` on the real `~/.cache/whatsapp-plugin` becomes the "current
version" and switches the shared daemon of ALL sessions to the copy's code. Test copies with their own
state and data directories, e.g. `claude --plugin-dir <copy> --settings
'{"env":{"WAPLUGIN_STATE":"<dir>/state","WAPLUGIN_HOME":"<dir>/data"}}'`.

## Removing everything

1. `whatsapp-ctl stop` (managed bridge only), `whatsapp-ctl reload` (stops the daemon).
2. `claude plugin uninstall whatsapp@<marketplace>` (removes `${CLAUDE_PLUGIN_DATA}`).
3. `rm -rf ~/.cache/whatsapp-plugin` and - only if the WhatsApp link and history are no longer needed -
   `~/.local/share/whatsapp-plugin` (then also remove the linked device in WhatsApp on the phone).

## Source

- `server/` - `whatsapp-mcp-server/` at `d86b98b` unchanged (MIT, `server/LICENSE`); `requirements.txt`
  exported from its `uv.lock`; `mcp-lists.json` generated from the running engine (initialize + the four
  `*/list` answers, `json.dump(..., indent=1, sort_keys=True)`, no trailing newline).
- `bridge/` - `whatsapp-bridge/` at `d86b98b` + local commits `c31dade` (go.mod/go.sum: whatsmeow
  2026-10-07, the versions the bridge on the author's machine runs with) and `c58e516` (`pairing.go`:
  every QR/linking code written to `./pairing/`, so a detached bridge can be paired). Upstream tests are
  not copied (the plugin's own tests are: `pairing_test.go`, `groups_test.go`).
  0.2.2: QR-loop deadlock after pairing fixed (`pairing.go`: `signalConnected`, `showQRCodes`; test
  `pairing_test.go`), up to 30 s wait for a stable connection after pairing. 0.3.0: group endpoints
  (`groups.go`, tests `groups_test.go`; one registration line in `main.go`).
- `bin/mux_stub.py`, `bin/mux_daemon.py` - templates of the skill `wspoldzielony-serwer-mcp` (state of
  18.12.2026) with the 0.2.0 changes: version record + announce + daemon command from the record (stub);
  yield to the current version when idle, legacy stubs via SO_PEERCRED, `mux/yield`, engine stop by stdin
  close + SIGTERM (daemon). Candidates for the skill templates.
