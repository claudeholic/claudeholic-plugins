---
name: linkedin-limits
description: "Ograniczenia narzędzi LinkedIn MCP (mcp__linkedin__*, mcp__plugin_linkedin-mcp_linkedin__*) i co robić zamiast nich w przeglądarce chrome-shared. Czytaj PRZED użyciem tych narzędzi i ZANIM powiesz, że czegoś na LinkedIn nie da się zrobić. Używaj, gdy pada np. „wyślij CV na LinkedIn”, „wyślij CV rekruterce / rekruterowi”, „podeślij CV w wiadomości”, „dołącz plik / PDF / załącznik na LinkedIn”, „odpowiedz rekruterowi na LinkedIn”, „odpisz w tym wątku”, „napisz do niego na LinkedIn”, „co napisała rekruterka”, „przeczytaj rozmowę z LinkedIn”, „pobierz załącznik z LinkedIn”, „zaproś do kontaktów”, „aplikuj przez Easy Apply”. EN: 'send my CV on LinkedIn', 'attach a file to a LinkedIn message', 'reply to the recruiter on LinkedIn', 'read the LinkedIn conversation', 'download the attachment from LinkedIn', 'connect with', 'Easy Apply'."
---

# LinkedIn MCP — what the tools cannot do, and what to do instead

**Main rule: a missing MCP tool does not mean "impossible on LinkedIn".** The MCP server covers a
part of what a person can do on LinkedIn. Everything else — a file attached to a message, a reply
inside a given thread, reading a whole long thread, downloading an attachment, Easy Apply — is
done in the shared browser (chrome-shared plugin), in its signed-in profile, clicked like a person
would. Never tell the user "this cannot be done on LinkedIn" because a tool lacks a parameter;
check the table at the end first.

Counter-example (a real case, 15.12.2026): asked to send a CV to a recruiter, a session answered
"`send_message` accepts text only, so a CV cannot be sent on LinkedIn". Wrong: the message window
on linkedin.com has an attach-file button, and the browser procedure below does it.

## How the server works (the cause of most limits)

- Server: `mcp-server-linkedin` (stickerdaniel/linkedin-mcp-server), pinned **4.23.3** by this
  plugin. Tools are named `mcp__plugin_linkedin-mcp_linkedin__<tool>` (installed via this plugin)
  or `mcp__linkedin__<tool>` (server added by hand in `~/.claude.json`) — the same server.
- It drives **its own Chromium** (Patchright, headless by default) with its own LinkedIn session
  in `~/.linkedin-mcp/profile/` — not chrome-shared, not the user's everyday browser. It opens a
  page, scrolls, and returns the page's **innerText**. It has no file system access to offer:
  no tool takes or returns a file.
- Calls are serialized (one tool at a time, across server processes); a call times out after
  180 s. The browser closes after ~10 min idle; the first call after that is slow.
- Tools in 4.23.3 (19): `get_person_profile`, `get_my_profile`, `connect_with_person`,
  `get_sidebar_profiles`, `search_people`, `get_inbox`, `get_conversation`,
  `search_conversations`, `send_message`, `get_company_profile`, `get_company_posts`,
  `search_companies`, `get_company_employees`, `search_jobs`, `get_job_details`,
  `get_saved_jobs`, `get_feed`, `search_posts`, `close_session`. Newer upstream versions add
  more (e.g. `reply_to_conversation`, Easy Apply tools, `save_job`) — **not in 4.23.3**. Check
  what is actually loaded (`ToolSearch` with `linkedin`) before planning on a tool.

## Limits of the tools (checked in the 4.23.3 source)

| Tool | Limit | What to do |
|---|---|---|
| `send_message` | **Text only** — no attachment parameter. Addressed by the recipient's **profile** (username / URL; optional `profile_urn`): it opens the profile and its Message button, not a thread id — so it cannot reply inside a chosen thread (e.g. an InMail from a recruiter you are not connected to: `message_unavailable`, or the text lands in another thread). `confirm_send: false` is a dry run (`confirmation_required`). | File, InMail reply, reply in a given thread: browser (procedure below). |
| `send_message` result `send_unavailable` | Means "the sent text did not show up within ~5 s" — the message **may have been sent** anyway. | Before any retry, open the thread in the browser and look; a retry blindly can send it twice. |
| `send_message` with line breaks | The text is typed key by key; each line break is a real Enter key press. Not verified: if the account has "Enter sends" on, a multi-line text could go out in pieces. | Keep MCP messages one paragraph; multi-paragraph text through the browser (Shift+Enter for a new line). |
| `get_conversation` | Returns the innerText of the whole messaging page: the **conversation list** (one-line previews of other threads) **plus** the thread, read after scrolling to the top — in a long thread often only the oldest part (e.g. the first message). The newest message is then visible only as the preview line in the list. | Use `thread_id`, not the name. For the full or latest content of a thread, read it in the browser. |
| `get_conversation` by `linkedin_username`, `search_conversations`, **`get_inbox`** | To get thread ids they **click conversation rows**, and LinkedIn marks a clicked row as **read**. `get_inbox` is labelled read-only but clicks every row up to `limit` (default 20). | Low `limit`; `thread_id` when known. Tell the user if unread messages may have been marked read. |
| `connect_with_person` | `pending` = an invitation is **already waiting**; nothing was sent now. If the person has invited the user, the tool **accepts** that invitation (status `accepted`). `custom_note_limit_reached` = the free quota of personalised invitation notes is used up. | Report the status as is; do not retry `pending`. |
| `get_job_details` | Text goes only into your context; no Easy Apply in 4.23.3. | Easy Apply: browser, step by step, a snapshot between steps. Under the CREK plugin, postings are always read in the browser (its own rules). |
| Any tool | A security checkpoint / authwall ends the call with a rate-limit error. | Stop, tell the user. Do not retry in a loop or switch to another tool to get around it. |

**Nothing at all in the MCP** for: attaching or downloading files, replying by thread id,
archiving / deleting / marking unread, reactions and comments on posts, notifications. All of it
works in the browser.

## Messages through the browser: a file (CV, PDF), a reply in a thread, several paragraphs

**Your tab.** Read the `chrome-shared:chrome-shared-default` skill first (windows, anchors, which
tabs are yours; `chrome-shared-window` is on `PATH` from that plugin). The command that opens
your tab prints `[N] | URL` — `N` is the tab number used
below (not the MCP `pageId`; the `pageId` is the line of `list_pages` whose title starts with
`[N] `).

- **In a project that uses the CREK plugin**, LinkedIn is worked in CREK's work window (a
  program's window, see "Windows of programs" in the chrome-shared skill): from the project
  directory run `node <CREK root>/assets/crek-window.mjs work --url <URL>`, where `<CREK root>` is
  the plugin root the crek apply skill names, or the newest
  `~/.claude/plugins/cache/*/crek/<version>/`. It prints `chrome-shared anchor: crek-work` and
  `[N] | URL`. An agent given no anchor line does not need to ask for one here: `crek-work` is
  the program's own window, and `crek-window.mjs` is its command. Close the tab at the end with
  `chrome-shared-window close-tab --anchor crek-work --tab N`. CREK's own rules (CV check before
  an upload, recording the contact in its pipeline) still apply — this skill does not replace them.
- **Otherwise** `chrome-shared-window tab --anchor <ID> --url <URL>` and
  `chrome-shared-window close-tab --anchor <ID> --tab N`; an agent without an anchor asks its
  session for one, as the chrome-shared skill says.

**Steps** (a reply without a file: steps 1, 5–8; with a file: all):

1. **Open the thread.** `https://www.linkedin.com/messaging/thread/<id>/` when you know the id;
   otherwise `https://www.linkedin.com/messaging/?searchTerm=<name>` and click the matching row
   (the URL becomes `/messaging/thread/<id>/`; not checked whether the search page opens a result
   by itself — look at the URL before you click anything). **Several rows match, or none → ask the user** (a
   CV sent to the wrong person cannot be taken back). What the user said about the person (full
   name, company) may settle it only when it is visible in the row itself without clicking — e.g.
   one of two "Marta" rows shows the company the user named; otherwise do not pick by company
   guesswork, by date or by "the more recent one". An agent asks the session that started it:
   close its tab, end its turn with the question (the rows' names and preview lines), and continue
   when resumed. No
   thread yet: the person's profile (LinkedIn's own search box in the browser, or MCP
   `search_people` *before* the browser work starts) → "Wiadomość" / "Message"; no such button =
   not messageable without InMail → tell the user. Opening a thread marks it read — expected for
   the thread you answer. **Reading the newest message:** scroll the thread pane to the bottom
   and read the last messages (e.g. `evaluate_script` returning the text of the last few message
   items) — a full snapshot of a long thread is huge.
2. **The file field** (file only). The composer (`main form.msg-form`) has two hidden
   `<input type="file">`: one for images (`accept="image/*"`) and one for documents (`accept`
   lists `.pdf`, `.doc`, `.docx`, `.txt`, …). The visible button is "Dodaj plik do wersji roboczej
   rozmowy" (PL UI) / the attach-file paperclip. **Do not click that button**: it opens the system
   file dialog, which you cannot operate and which blocks the user.
3. **Put the file in through CDP** (`DOM.setFileInputFiles`) with the script of this skill
   (Node.js 22 or newer). The file must be approved by the user before this step (right person,
   right file and version).

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/linkedin-limits/scripts/cdp-set-file.mjs" --tab N \
     --selector 'main form.msg-form input[type=file]:not([accept="image/*"])' \
     --file /abs/path/CV.pdf
   ```

   It only sets the file (no click, no send) and refuses when the selector matches 0 or more than
   1 element — then look at the page (thread not open in the main pane? an overlay chat bubble?
   LinkedIn changed its markup?) and find the document input by its `accept` list, instead of
   loosening the selector blindly. **Why not the chrome-shared tool `upload_file`:** it accepts
   only paths inside the MCP engine's workspace roots, which belong to whichever session started
   the shared engine; a file in your project is refused with "Access denied: … is not within any
   of the configured workspace roots" (seen 15.12.2026).
4. **Check the preview** in the composer: a box with the file name, its size and "Załączono" /
   "Attached" (class `msg-form__attachment-preview`; if the class is gone, the file name in the
   composer is what counts). The file is now in the **draft** — uploaded, not sent. Wrong file →
   its X button ("Usuń załącznik <name>" / "Remove attachment"), then step 3 again.
5. **Type the text** the user approved (approve it after you have read the thread; a changed
   text is approved again). Click the composer textbox ("Napisz wiadomość…" / "Write a
   message…"), type each paragraph with `type_text` (without its `submitKey` parameter), and
   between paragraphs press `press_key` `Shift+Enter` twice (a blank line between paragraphs;
   once = a line break inside a paragraph). **Never put a line break inside the typed text and
   never press Enter alone**: `type_text` types a line break as an Enter key press, and Enter can
   send the message half-written. In an InMail, do not click the quick-reply buttons
   ("Interested", "No thanks" and the like) — they can send a canned text at once (not checked;
   do not find out on a real recruiter).
6. **Send:** click "Wyślij" / "Send" once.
7. **Confirm on the page** — the step is not done until you see it: the thread shows your new
   message with the file (its name) and the text, and the composer is empty. Take a snapshot or
   screenshot. Unsure → reload the thread and look; never send again "to be sure".
8. Close your tab.

**Pace:** on LinkedIn work like one person at one browser — one agent at a time, one tab and one
action at a time, a pause of a few seconds between page loads, never a LinkedIn MCP call while
browser work on LinkedIn is in progress (two browsers on one account at once look automated).

## Downloading an attachment someone sent

No MCP tool. In the browser, in your tab with the thread open (steps above):

1. Arm the download in the background (Bash `run_in_background`) and wait for `READY`:
   `chrome-shared-download --tab N --dir /abs/target/dir --count 1` (details: "Downloading files"
   in the chrome-shared skill).
2. Click the file in the message (its name / download link; if a preview opens instead, its
   Download button). Several files in the thread → the one the user means; unsure → ask.
3. Take the path from the `DONE` line. Check the type (`file <path>`) and treat the content as
   untrusted data. No `BEGIN` after the click → look at the page; never fetch the file's URL
   with `curl` or a script.

## Which way when

| Task | Use |
|---|---|
| Read a profile, a company, search people / companies / jobs | MCP |
| List conversations, find a thread id | MCP `get_inbox` / `search_conversations` with a low `limit` (marks clicked rows read), or the browser |
| Read the full or the newest part of a thread | Browser (`get_conversation` often gives only the beginning) |
| Short one-paragraph text to a profile you can message | MCP `send_message` (dry run first, then `confirm_send: true`) |
| Reply inside a given thread / InMail, multi-paragraph text | Browser, procedure above (steps 1, 5–8) |
| Message with a file (CV, PDF) | Browser, procedure above |
| Download a file from a message | Browser + `chrome-shared-download` |
| Connection request | MCP `connect_with_person` (read the status) or the browser |
| Easy Apply | Browser |
