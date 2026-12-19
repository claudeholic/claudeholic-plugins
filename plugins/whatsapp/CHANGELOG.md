# Changelog

## 0.3.3 - 2026-12-19

Fix from the 0.3.2 review: a switch of a running bridge could end with no bridge.

- Right after the old bridge had been stopped, 0.3.2 sometimes still found its REST port open (the process
  was counted as gone while it was still tearing down: a multi-threaded process shows its main thread as a
  zombie while other threads still hold the sockets and the bridge lock), took that for "another process
  started the bridge", started nothing and said so - wrongly. Now a process counts as gone only when all its
  threads are, the plugin then waits until the port is closed and the bridge lock is free before starting
  the new binary (port and lock are the criterion; the /proc state is only a hint), "busy" is accepted only
  when a bridge process really runs, and if none runs the previous binary is started. `whatsapp-ctl stop`
  waits the same way. `upgrade-bridge` also writes its messages to `ctl.log`.

## 0.3.2 - 2026-12-19

Fix from the 0.3.1 review: a new bridge binary is never started without a way back.

- 0.3.1 started an already built new binary without a fallback when the bridge was not running (session
  start after a reboot, `upgrade-bridge`, also `setup`) and wrote it to `config.env` first. If that binary
  did not come up, no bridge was left, every following session started the broken binary again, and
  `whatsapp-ctl upgrade-bridge` still ended with 0. Now `config.env` keeps naming a binary that has
  worked; a new one is started as a trial and taken over only after it has opened its REST port, otherwise
  it is stopped and the previous binary is started again (and not retried automatically). This applies to
  every path that starts a new binary.
- `whatsapp-ctl upgrade-bridge` reports success only when the bridge runs and answers `/api/health`.
- Skill: the "Plugin updates" section no longer splits the "How it works" list.

## 0.3.1 - 2026-12-19

Bridge updates without manual steps, fixes from the 0.3.0 review:

- After a plugin update the plugin-managed bridge is switched to the binary of the new version by itself:
  `ensure-bridge` (session and engine start) detects a bridge running an older binary, builds the new one
  in the background and switches when the bridge is idle and connected - a few seconds without sending,
  no re-pairing. Engines >= 0.3.1 hold bridge calls during the switch. If the new bridge does not come
  up, the old binary is started again and that binary is not retried automatically. Only the plugin
  version of the most recently started session does this. `BRIDGE_AUTO_UPGRADE=no` in `config.env` turns
  it off.
- New command `whatsapp-ctl upgrade-bridge`: build + switch at once (one command for the user; lists
  missing build tools such as Go). `status` shows `bridge binary OUTDATED` / `up to date` and the last
  upgrade; `setup` points to `upgrade-bridge` when the running bridge is older than the one it built.
- The group tools' answer for an old bridge says whether the update is running (wait and repeat once) or
  names the single command `whatsapp-ctl upgrade-bridge`.
- Fix: `whatsapp-ctl stop` returned right after SIGTERM; a `start` right after it found the port of the
  still exiting bridge open, said "running", and no bridge was left. `stop` now waits for the exit, and
  `start` waits for a bridge that still holds the bridge lock.
- Fix: `Unknown tool: create_group` right after an update (the call reached the previous version's daemon
  during the hand-over). The stub repeats such a call for a tool on its own tool list (up to ~40 s).
- Skill: plugin updates described for the user in two sentences; `upgrade-bridge` instead of setup + stop
  + start.

## 0.3.0 - 2026-12-19

WhatsApp groups:

- New tools `create_group(name, participants)` and `add_group_participants(group_jid, participants)`
  (`lib/groups.py`) and bridge endpoints `POST /api/create-group`, `POST /api/group-add-participants`
  (`bridge/groups.go`, whatsmeow `CreateGroup` / `UpdateGroupParticipants`, same token + Host check as
  the other endpoints). All participants are validated and checked with WhatsApp first; nothing is
  created or changed when an entry is invalid or not registered (the answer lists them). Group name up to
  25 characters (whatsmeow). Per-participant results: `added`, `not_added` (WhatsApp error code,
  `add_request`), `skipped` (own number, already members). A timeout answer says the group MAY have been
  created. The new group is recorded in `messages.db`.
- Skill: group creation and adding people follow the sending rules - only on the user's explicit
  instruction, participants only from the address book, confirmation of the numbered list before the
  call; what to do with `not_added` and with a bridge built by 0.2.x.
- `server/mcp-lists.json` regenerated (17 tools); the tool-list cache key changes with the version and the
  list checksum, so sessions started with 0.3.0 see the new tools without waking the engine.
- After the update a plugin-managed bridge keeps running the 0.2.x binary until `whatsapp-ctl setup`
  rebuilds it and the bridge is restarted (`whatsapp-ctl stop`, `whatsapp-ctl start`); until then the
  group tools answer that the bridge has no group endpoint. Other tools are unaffected.

## 0.2.2 - 2026-12-19

Fixes from the first installation on another machine (WSL Ubuntu, fresh install, QR pairing):

- Bridge: after a QR pairing it never opened its REST API (sending failed until `whatsapp-ctl stop` /
  `start`). The QR loop's blocking send on a one-slot channel that the PairSuccess handler had already
  filled hung the main goroutine; history and incoming messages were still processed. The send is
  non-blocking now (`bridge/pairing.go`, regression test `bridge/pairing_test.go`); after pairing the bridge
  waits up to 30 s (was 2 s) for whatsmeow's reconnect before giving up.
- `whatsapp-ctl pair` waits after "PAIRED" until the REST API listens and restarts a bridge that hangs
  without it (binaries built by 0.2.1 and older); `whatsapp-ctl start` restarts such a hung bridge
  (paired, running > 2 min, port closed); `status` points it out.
- Engine venv: Python 3.11-3.13 (`uv venv --python ">=3.11,<3.14"`; without uv only such interpreters are
  taken). uv used to pick a system Python 3.14, for which the pinned pydantic-core 2.33.0 has no wheel, and
  the source build failed. A venv left with an unsupported Python by an earlier failed setup is recreated.
- Bridge build: setup checks that the C compiler finds the C library headers (`stdint.h`, `pthread.h`;
  Debian/Ubuntu package `libc6-dev`) before building; `status` lists missing build tools for a managed
  bridge without a binary; go build uses the C compiler that was checked.
- Skill: commands with `sudo` are given to the user to type in a separate terminal window (the Bash tool
  has no terminal for the password); `libc6-dev` in the requirements; Python range explained; hung bridge
  in Troubleshooting.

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
