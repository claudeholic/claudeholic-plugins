---
name: whatsapp
description: How to send WhatsApp messages on the user's behalf (signature, introducing yourself, choosing the recipient ONLY from the phone's address book) and how to use, set up, pair, move and troubleshoot the WhatsApp tools of the `whatsapp` plugin (mcp__plugin_whatsapp_whatsapp__* - search_address_book, list_chats, list_messages, send_message, create_group, ...). Use it BEFORE the first WhatsApp tool call in a session, for every message you send, before creating a WhatsApp group or adding people to one, whenever the user names a recipient ("send it to Anna", "text Mark"), when several contacts share a name, when a WhatsApp tool says "WhatsApp plugin is not ready", when the tools are missing or failed in /mcp, when the user wants to install/set up/pair/link WhatsApp, scan a QR code, move an existing bridge into the plugin, or asks why WhatsApp does not work. PL: "wyślij na WhatsAppie", "napisz do Kasi", "załóż grupę na WhatsAppie", "dodaj Anię do grupy", "wyślij Oli", "podeślij Markowi", "przeczytaj wiadomości z WhatsAppa", "skonfiguruj WhatsApp", "sparuj WhatsApp", "kod QR WhatsApp", "WhatsApp nie działa", "przenieś most WhatsAppa do pluginu".
---

# WhatsApp plugin

Tools: `mcp__plugin_whatsapp_whatsapp__<tool>` - search_address_book, search_contacts, get_contact,
list_messages, list_chats, get_chat, get_direct_chat_by_contact, get_contact_chats, get_last_interaction,
get_message_context, send_message, send_reaction, send_file, send_audio_message, download_media,
create_group, add_group_participants.

Helper command: `whatsapp-ctl` (on the Bash tool's PATH while the plugin is enabled; full path
`${CLAUDE_PLUGIN_ROOT}/bin/whatsapp-ctl`).

## Sending a message

You write on behalf of the phone's owner (the user). The people who receive it must be able to tell that
an AI wrote it, and it must reach the person the user meant. A sent message cannot be taken back.

### Signature and introduction

- Your signature is **Claude** (the default) unless the user has set the plugin setting `ai_signature`.
  Its value in this session: **${user_config.ai_signature}** - Claude Code fills this in only when the
  setting has been saved; if the value shown starts with `${` or is empty, the setting is not set and the
  signature is **Claude**. This line decides for this session; no command is needed to find it out. The
  user changes it with `/plugin configure whatsapp@<marketplace>`.
- **Every** message you send ends with a separate last line containing only the signature - also a
  message that is just a link, also a reply in a group.
- **First message to a person:** if their chat has no message from you yet, start with a short
  introduction: who you are (an AI assistant, by the signature name) and on whose behalf you write (the
  user's first name; if you do not know it, ask). Check with `list_messages(chat_jid=<jid>,
  query=<signature>, include_context=false)`: an earlier message with `is_from_me` true that ends with
  the signature line means you have already introduced yourself.
- Write in the language of the conversation with that person.

### The recipient - ONLY from the phone's address book

When the user says "send it to Anna", they mean the person saved as Anna **in their phone's address
book**. The name someone set in their own WhatsApp profile means nothing - anyone can call themselves
"Anna". WhatsApp also adds everyone from the user's groups (e.g. other parents from a school group) to its
contact list under their profile name and can even show an empty private chat with them. Those people are
**not** the user's contacts, although most tools show them exactly like real ones.

**The only source:** `search_address_book(query)` (from a terminal: `whatsapp-ctl find-contact <name>`).
Give a short stem in the nominative ("Ann" for "send it to Anna" - finds Annie too). Case and
diacritics are ignored ("Lukasz" finds "Łukasz"), but nicknames are not guessed: if nothing is found, try
the nickname or full form ("Kate" / "Katherine"). It returns two groups:

- `in_address_book` - name saved by the user (`address_book_name`) plus the profile name; send only to
  these;
- `profile_name_only` - self-chosen profile names, NOT the user's contacts; never send to them without
  the user's explicit confirmation of the number;
- `saved_under_other_name` - people in the address book under a different name whose profile name
  matches; information only (you may mention them), never a reason to send to them.

**Never choose a person from:**

- `search_contacts`, `get_contact` - their `name`/`display_name` mixes address-book and profile names
  and you cannot tell which is which (use them at most to look up a number you already have);
- `list_chats` or chat names - a chat with someone outside the address book carries their profile name;
- `sender_name` in messages, `get_last_interaction` - profile names too;
- guesses from circumstances ("there is a private chat with her", "she wrote recently", "she is in the
  class group").

| `in_address_book` result | What you do |
|---|---|
| exactly 1 person, the user told you to send | send to that person |
| 0 people | do not send; say nobody with that name is in the address book and show `profile_name_only` with numbers |
| 1 person, but the name is only in the description of someone else's entry (e.g. "John Smith wife Anna" for "Anna") | that is someone else's entry - do not send; show it and ask |
| 2 or more | do not send; show the numbered list (number + address-book name) and wait until the user picks one |
| the tool returns an error or nothing | do not send and do not look in other sources; tell the user the address book cannot be checked and ask for the number |

- **jid:** send to `<number>@s.whatsapp.net`; the phone number is the part before `@`. A jid ending in
  `@lid` is WhatsApp's internal id, **not a phone number**. If the person from the address book has only
  such a jid (the tool then adds a `warning`), show it to the user and ask instead of sending.
- **Send at once or show a draft:** when the user explicitly says to send ("send", "text", "write to")
  and the recipient is certain, send without showing a draft. When they ask for a draft ("prepare",
  "draft"), show it and wait for "send".
- Ask as plain text with a numbered list, not in a choice dialog. When in doubt, ask - do not guess.

**Done when:** the recipient's number comes from `in_address_book` (or the user gave it), the message
ends with the signature line, and you tell the user to whom and to which number it went.

**Example (anonymized).** The user says "send Anna the link". `search_address_book("Ann")` returns
`in_address_book`: one entry, "Anna (gym)", 15550000001; `profile_name_only`: four people whose profiles
say "Anna", one of them with a private chat and a message from yesterday. You send to 15550000001 only,
ending with the signature line (and an introduction if Anna has had no message from you). Choosing by the
chat name and the latest activity would have picked a stranger from a group: a real mistake of this kind
made the user delete the message - the person it went to was not in the address book at all.

### Other sending rules

- Send only what the user asked for, to the recipient the user confirmed.
- `send_file` / `send_audio_message`: the bridge accepts only files under
  `~/.local/share/whatsapp-mcp/outbox/` (or directories listed in the bridge's `WHATSAPP_MEDIA_ROOTS`) -
  copy the file there first.
- `send_message` does not return the id of the sent message; find it with `list_messages` if needed.

### Creating a group, adding people to a group

`create_group(name, participants)` and `add_group_participants(group_jid, participants)` act at once and
cannot be taken back: every person gets a notification, sees the group, its name and the other members'
phone numbers. Treat them like sending, only stricter:

- **Only on the user's explicit instruction** to create a group / add someone ("create a group with Anna
  and Mark", "add Kate to the trip group"). Never as a side step of another task, never because it
  "would be handy".
- **Every participant from the address book**, exactly as for a recipient (section above):
  `search_address_book` for each name, only `in_address_book` entries; 0 or 2+ matches, an `@lid`-only
  entry or an error -> ask, do not guess. A number the user typed is fine.
- **Confirmation before the call, always** (also when the user said "create it"): show the group name and
  a numbered list - address-book name + phone number for every person (for adding: also the group name
  and JID) - and wait until the user confirms that list. Any change of the list means a new confirmation.
- Name: at most 25 characters (whatsmeow documents a 406 error for longer names); the tool refuses longer
  ones. Do not add the user's own number - WhatsApp adds the creator by itself.
- The bridge checks every number with WhatsApp first; if any entry is invalid or not registered, it
  creates nothing (adds nobody) and lists them (`invalid`, `not_registered`) - tell the user, do not drop
  people silently and do not retry with a changed list without asking.
- After success tell the user the group name, its JID and the `not_added` list: people WhatsApp did not
  add (`error_code`; `add_request` means WhatsApp returned an invitation code instead - the plugin sends
  no invitations, the user can invite them from the phone). `add_group_participants` skips people already
  in the group (`skipped`).
- A message to the new group is a separate step: only if the user asked for one, with `send_message` to
  the group JID and the usual signature line.
- `Unknown tool: create_group` right after a plugin update is retried by the plugin itself for ~40 s; if
  it still reaches you, wait a few seconds and repeat the call once (nothing was created).
- An error saying the group **MAY** have been created (no answer in time): do not call the tool again;
  check `list_chats(query=<group name>)` and tell the user.
- "The running WhatsApp bridge is an older version without group support": follow the tool's answer -
  either the plugin is updating the bridge by itself (wait as it says, then repeat once), or it names
  one command: with the user's consent run `whatsapp-ctl upgrade-bridge --plugin-data "${CLAUDE_PLUGIN_DATA}"`
  (Bash timeout 10 min; builds the new bridge or says what is missing, then switches to it - a few
  seconds without sending, no re-pairing, back to the old bridge if the new one does not start). An
  external bridge (MODE external in `whatsapp-ctl status`) has to be updated by its owner.

## How it works (so you do not break it)

- One **WhatsApp bridge** process per user keeps the link to the phone and stores messages in SQLite.
  It is shared by ALL Claude sessions and keeps running after a session ends. A bridge the plugin manages
  is started by the plugin whenever it is not running (session start, engine start).
- Every session runs only a small stub; the real server (engine) is ONE shared process behind a daemon.
  It starts on the first tool call and goes to sleep after 2 h without calls. **The first call after a
  pause or after a plugin update can take a few seconds - wait, do not retry, do not report it as an
  error.**
- After a plugin update (or going back to an older version) the shared processes switch to the version
  of the most recently started session as soon as no call is in progress.
- Reading tools work from the local database even when the phone is offline; sending needs the bridge
  connected to WhatsApp.

## Plugin updates

What to tell the user (these two sentences are enough): "After an update the plugin brings the WhatsApp
bridge up to date by itself - it builds the new version in the background and switches to it when nobody
is sending (a few seconds without sending, no new QR code). If it cannot do that alone (for example Go is
missing), it says so and one command fixes it: `whatsapp-ctl upgrade-bridge`."

- `whatsapp-ctl status` shows `bridge binary OUTDATED` and what is going on; run
  `whatsapp-ctl upgrade-bridge --plugin-data "${CLAUDE_PLUGIN_DATA}"` only with the user's consent.
- Whenever the new bridge does not come up - switching a running bridge or starting a stopped one - the
  previous bridge is started again at once and that new build is not retried automatically (each try
  interrupts WhatsApp for all sessions); `upgrade-bridge` then ends with an error, never with success. `BRIDGE_AUTO_UPGRADE=no` in `~/.local/share/whatsapp-plugin/config.env` turns the
  automatic switch off.

## Rules

1. **Never kill, restart or start by hand** `whatsapp-bridge`, `mux_daemon.py`, `engine_main.py` or
   `mux_stub.py` (`pkill`, `kill`, running the bridge binary yourself). They serve other sessions; a
   second bridge on the same account breaks the WhatsApp link. If something looks wrong: run
   `whatsapp-ctl status`, show the user the result, and stop.
2. `whatsapp-ctl stop` / `start` / `reload` / `upgrade-bridge` / `migrate-store` only when the user asks
   for it (or agrees after you explain why).
3. Never delete or edit anything in the bridge store (`messages.db`, `whatsapp.db`, `.bridge-token`).
   Deleting `whatsapp.db` un-pairs the account.

## When a tool says "WhatsApp plugin is not ready" (first run)

Do the steps in order; show the user each command's result. Long commands: run them yourself with the
Bash tool (timeout 10 min), do not ask the user to type them unless noted.

**Commands with `sudo` are always typed by the user.** sudo asks for a password in a terminal, and the
Bash tool has none - running sudo there fails or hangs. Show the user the exact command, ask them to type
it in a separate terminal window (WSL: the Ubuntu window), wait until they say it is done, then check the
result yourself (e.g. `whatsapp-ctl status`) and continue.

1. `whatsapp-ctl status` - see what is missing (for a plugin-managed bridge it also lists missing build
   tools under `bridge build`).
2. Requirements (Linux, including WSL 2 with Ubuntu/Debian). Check, and ask the user before installing
   anything:
   - `python3` (>= 3.8, for the plugin itself) - present on Ubuntu/Debian.
   - `uv` (recommended): `curl -LsSf https://astral.sh/uv/install.sh | sh` (no sudo; then use
     `~/.local/bin/uv` or a new shell). The engine needs Python 3.11-3.13 (its pinned dependencies have
     no ready-made packages for 3.14 yet); setup asks uv for that range, and uv downloads a matching
     Python by itself when the system has only an older one (Ubuntu 22.04: 3.10) or a newer one (3.14).
     Without uv the system needs Python 3.11-3.13 and `python3-venv`.
   - For a bridge managed by the plugin (new, or moved with `migrate-store`): a C compiler with the C
     library headers - `sudo apt install gcc libc6-dev` (the user types it, see above; without
     `libc6-dev` the build fails with "stdint.h: No such file or directory") - and Go >= 1.21. Debian 12
     ships Go 1.19 - too old; install the official build without sudo:
     `curl -LO https://go.dev/dl/go1.26.0.linux-amd64.tar.gz && mkdir -p ~/.local && tar -C ~/.local -xzf go1.26.0.linux-amd64.tar.gz`
     (`arm64` instead of `amd64` on ARM).
3. Setup (creates the engine environment, builds the bridge if needed, writes the config):
   `whatsapp-ctl setup --plugin-data "${CLAUDE_PLUGIN_DATA}"`
   - If a whatsapp-bridge is already running on this computer, setup uses it as **external** (never
     started, stopped or re-paired by the plugin) and prints how to hand it over to the plugin
     (`migrate-store`, below). Nothing else to do now - go to step 5.
   - Otherwise the plugin manages its own bridge (data in `~/.local/share/whatsapp-plugin/bridge/`).
4. Pairing (only for a new plugin-managed bridge; the phone must be at hand):
   - Best: the user runs in a terminal (WSL: the Ubuntu window) `${CLAUDE_PLUGIN_ROOT}/bin/whatsapp-ctl pair`
     and scans the QR that is redrawn every ~20 s (WhatsApp > Settings > Linked devices > Link a device).
     It ends with "PAIRED".
   - Without a terminal for the user: run `whatsapp-ctl pair --png --no-wait` - it opens the QR image
     (WSL: in the Windows image viewer); the code changes every ~20 s, so the user may need to re-open it
     (`whatsapp-ctl pair --png --no-wait` again).
   - Or a linking code instead of QR (ask the user for the phone number with country code, digits only):
     `whatsapp-ctl pair --phone <number> --no-wait` prints an 8-character code; the user enters it in
     WhatsApp > Linked devices > Link a device > "Link with phone number instead".
   - Check with `whatsapp-ctl status` (`paired yes`, `bridge port ... listening`, `WhatsApp connected`).
     History download continues in the background for minutes. `whatsapp-ctl pair` (without `--no-wait`)
     itself waits after "PAIRED" until the bridge opens its REST API (needed for sending) and restarts a
     bridge that hangs without it - no re-pairing.
5. Repeat the tool call once. If the server shows as failed in `/mcp`, the user selects Reconnect there
   (or starts a new session).

## Moving an existing bridge into the plugin (only on the user's request)

A bridge started by hand before the plugin (MODE=external) keeps working, but the plugin cannot restart
it. `migrate-store` moves its data into `~/.local/share/whatsapp-plugin/bridge/store` and switches the
plugin to managing the bridge, **without re-pairing**:

1. `whatsapp-ctl migrate-store <store dir from whatsapp-ctl status> --plugin-data "${CLAUDE_PLUGIN_DATA}" --dry-run`
   - only checks; show the plan to the user.
2. With the user's consent: the same command with `--yes` instead of `--dry-run` (Bash timeout 10 min).
   Sending does not work for about a minute; reading keeps working. It stops the old bridge only after
   copying the files, copies the databases with SQLite's backup API, and rolls everything back by itself
   if anything fails before the new bridge starts. If the new bridge exits after it has already used the
   copy, it does NOT roll back (the old keys may be outdated) and says so - then follow its message.
3. Afterwards never start the old bridge again: its store is an outdated copy, and two bridges with one
   linked-device identity break the link.
4. If it prints a NOTE about standalone `whatsapp-mcp-server` processes: Claude sessions started before
   the plugin still read the old store. Tell the user to close or restart those sessions.

## WSL notes

- Run `claude` in the WSL terminal. The Claude Desktop app's WSL sessions do not load plugins.
- WSL shuts down a distribution it considers idle (`instanceIdleTimeout`, default 15 s; Microsoft's
  docs do not say whether a background process like the bridge counts as activity - unverified). If it
  stops, the bridge stops with it and messages are not received until the next Claude session starts the
  bridge again (missed messages may arrive when it reconnects - not verified). To rule this out the user
  can set in `%UserProfile%\.wslconfig`: `[general]` / `instanceIdleTimeout=-1` (then `wsl --shutdown` once).

## Troubleshooting

- `whatsapp-ctl status` - config, engine, bridge port, WhatsApp connection, pairing, signature, current
  plugin version, processes.
- `whatsapp-ctl logs` - last lines of the plugin logs (`~/.cache/whatsapp-plugin/`).
- Reading works but sending fails, and `whatsapp-ctl status` shows `bridge port ... NOT listening` with
  "hung after pairing": bridges built by plugin versions up to 0.2.1 hang like this after a QR pairing.
  With the user's consent run `whatsapp-ctl start` (it restarts the hung bridge, no re-pairing), then
  `whatsapp-ctl setup --plugin-data "${CLAUDE_PLUGIN_DATA}"` once to build the fixed bridge (it takes
  effect at the next bridge start).
- `create_group` / `add_group_participants` say the bridge is an older version: see "Plugin updates"
  above (`whatsapp-ctl upgrade-bridge` with the user's consent, if the plugin does not do it by itself).
- "WhatsApp not connected" with an external bridge: the plugin cannot fix it; tell the user where the
  bridge runs (STORE_DIR in status) and let them handle it.
