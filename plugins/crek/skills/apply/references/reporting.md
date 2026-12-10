# Reporting results

The user reads these reports several times a week and compares them against each other. A layout
that changes between runs forces them to re-read the format instead of the content, so the shape
below is fixed. Language follows `presentation.language`; extra wording rules come from
`presentation.rules`.

## Language

Fixed wording — column headers, the standard cell values below, section headings, CREK
`communication` phrases, the phrases written into `notes`, script output — is never improvised: it comes from
`${CLAUDE_PLUGIN_ROOT}/assets/i18n.json`, a dictionary `{"en": {...}, "pl": {...}}` with stable keys
(`report.col.*`, `report.value.*`, `report.section.*`, `comm.*`, `note.*`, `match.*`, `ui.*`). Templates
carry `{placeholders}`, filled in literally (`report.value.batch_count` → EN `10 of 62` /
PL `10 z 62`).

**Resolving the language** (this is the one place the rule is defined; scripts implement the same):

1. Take `presentation.language`, trimmed, case-insensitive.
2. A code that is a key of i18n.json (`en`, `pl`) is used as is; a code with a region (`en-GB`,
   `pl_PL`) uses its base code.
3. A name is matched against each dictionary's `language_names` — `English`/`angielski` → `en`,
   `Polish`/`polski` → `pl`.
4. No value at all → `pl`, the plugin's default (it is made for the Polish job market).
5. Anything else → `en`: a user who asked for a language CREK has no dictionary for is better
   served by English than by Polish.

The resolved code decides only the fixed wording. Free text Claude writes (the verdict, drafts,
explanations) follows `presentation.language` as written. To add a language, add a dictionary
with every key of `en` and its `language_names`.

## The table

Every posting list — a scan, a single analysis, a "what is still open" summary — uses these columns
in this order, headers taken from `report.col.*` in the resolved language:

| Key | `tab` | `posting` | `rate` | `match` | `pros` | `cons` | `comments` |
|---|---|---|---|---|---|---|---|
| EN | Tab | Posting | Rate | Match | Pros | Cons | Comments |
| PL | Tab | Oferta | Stawka | Dopasow. | Plusy | Minusy | Komentarze |

So the header row the user sees is either

| Tab | Posting | Rate | Match | Pros | Cons | Comments |
|---|---|---|---|---|---|---|

or

| Tab | Oferta | Stawka | Dopasow. | Plusy | Minusy | Komentarze |
|---|---|---|---|---|---|---|

The columns mean the same in every language. Below they are named by their English header.

- **Tab** — the number the user sees in the tab strip, `—` when the posting is not open. With the
  chrome-shared plugin that is the `[N]` prefix its extension adds to every tab title (a tab titled
  `[21] Praca GenAI Engineer…` is `21`; in `list_pages` output `8: [21] …` it is `21`). It is **not**
  the MCP `pageId` (the leading `8:`) and **not** the tab's position in the window — the user can see
  neither, and both change. See chrome-shared's skill, section *Tabs numbered for the user*. Re-run
  `list_pages` right before printing the table: numbers are only valid for tabs that still exist.
  Every tab of a batch carries one, because the whole batch opens in the shared profile (*The
  batch window* below): the Tab column is never a position counted in a window. If the browser
  adds no prefix (e.g. a fallback browser over raw CDP), give the browser and the page title
  instead of a number.
- **Posting** (`report.col.posting`) — `Company — Title`. Agency and end client both, when known: `Acme Talent — DevOps / SRE
  (Globex)`. Never reproduce gender-suffix legalese from the title.
- **Rate** (`report.col.rate`) — as posted, in the posted unit, with the unit suffix from
  `report.unit.*`: `174–209/h`, EN `20–27k/mo` / PL `20–27k/mies`, and when there is no rate
  `report.value.not_disclosed` (EN `not disclosed` / PL `nie podano`). Do not convert silently; if
  a comparison needs converting, say so in the verdict.
- **Match** (`report.col.match`) — the 1–10 score from `scoring.md`, already lowered by any failed blocker. Nothing
  else goes in this column. Only a posting closed to the candidate's country gets `—` here.
- **Pros** (`report.col.pros`) — covered mandatory requirements, named. Two to four, comma-separated.
- **Cons** (`report.col.cons`) — uncovered mandatory requirements and partials with their reason.
  Same length. An empty cell means nothing is missing — rare, and worth a second look before
  printing it. Blockers belong here too, worded by the standard values:
  `report.value.core_tech_blocker` (EN `Azure as the core of the role` / PL `Azure jako rdzeń
  roli`), `report.value.employment_only` (EN `employment contract only` / PL `tylko UoP`). A
  blocker is just the strongest minus — it does not need a separate section.
- **Comments** (`report.col.comments`) — the user's prior decisions and opinions
  (`report.value.accepted`: EN `accepted` / PL `zaakceptowane`; `report.value.revisit_later`:
  EN `revisit later 17.09` / PL `przemyślę później 17.09`), Claude's short suggestion
  (`report.value.suggest_apply` / `suggest_skip`: EN `apply`, `skip` / PL `aplikuj`, `odpuść`), or
  both. A ruling the user worded themselves is quoted as they wrote it, in their language. This
  column carries memory across sessions: when the user already ruled on a posting, that ruling
  appears here, not in the verdict. When the user has not spoken, Claude's suggestion goes here
  instead. Suspected repeats and reposts use their templates too:
  `report.value.likely_same_posting` for a `!` hit from `crek-match.mjs` — same agency, same
  normalised title, overlapping rate (EN `likely the same posting as #503 Tailspin, applied 16.10` /
  PL `najpewniej to samo ogłoszenie co #503 Tailspin, applied 16.10`) — in the table only when that
  entry is `new`, `skipped` or `declined`: a likely repeat of something applied to is not a row
  at all (*Repeats of applied postings*);
  `report.value.possibly_same_client` (EN `possibly the same client as #71 Litware, applied 12.09, no
  response` / PL `możliwie ten sam klient co #71 Litware, applied 12.09, bez odpowiedzi`) and
  `report.value.repost_first_published` (EN `repost — first published 24.09` / PL `repost —
  pierwotnie 24.09`). A posting that closed is not a row at all (*Closed postings*); in a list
  of sent applications a closed one carries `report.value.closed` here. A posting met again
  after it was set aside unreviewed (`skipped`) uses
  `report.value.previously_skipped` (EN `previously skipped without review (#123, 30.10)` / PL
  `wcześniej pominięte bez przeglądu (#123, 30.10)`) — never "declined", never "already in the
  pipeline", and the earlier skip is no reason to suggest skip: score and suggest as for a new
  posting.

Sort by score, highest first. Ties break by rate — compare rates converted to PLN/h, or to the
currency of `criteria.blockers.min_rate` when that is not PLN (monthly ÷ 168,
annual ÷ 12 ÷ 168, day ÷ 8, foreign currency at the current rate), but print them as posted.
Postings without a rate go after those with one at the same score. Unscored postings (`—`) go last.

## Batches of ten

A scan or a pool of open postings is shown **ten at a time** by default, not as one long table.
The user decides on each batch, and a table of eighty rows gets skimmed rather than read. If the
user asks for a different size (EN "show 5", "next 20" / PL "pokaż 5", "kolejne 20"), use that
size for this batch.

- The first batch is the top of the whole sorted list. Say how many postings there are in total
  (`report.value.batch_count`: EN `10 of 62` / PL `10 z 62`), so the user knows how much is left.
- Every posting in a batch is open in the browser and its tab number is in the Tab column — that
  is what the Tab column is for. A batch printed with `—` in every Tab cell is a broken batch.
- **When a batch may be replaced — both conditions, never just one:**
  1. the user has **verified the current batch** and you have their confirmation of it — a ruling on
     its postings or an explicit close (see *User commands* below),
  2. **and** the user asks for the next one.
  A batch the user has not ruled on stays open, untouched. A finished scan, an agent's report or a
  new list you happen to have ready is **not** a request for it: say in one line that it is ready
  (how many postings, the best one) and wait. One message carries at most one batch table.
- **Switching to the next batch, once both conditions hold:** open the new batch in a new batch
  window, in table order, and close in the same step every tab of the previous batch **and every
  other tab this session or its agents left open** (postings opened on request, research pages,
  finished forms and CV previews in the work window) — `crek-batch-tabs.mjs open --rows
  … --replace <those [N]>` (*The batch window* below); a scan's window still open closes with
  `crek-window.mjs close-scan --name <the scan>`, tabs without an `[N]` (a fallback browser's tab)
  with the tool that opened them. A form left for the user to finish stays open in the work window
  until the user says it is done. Only tabs the user opened themselves stay. Then run `crek-batch-tabs.mjs check` on the new batch and list the pages: the
  new window holds exactly the batch, and nothing of this session is left anywhere else. Never
  report "closed the previous batch" without this check. Never leave the old batch open next to
  the new one, and never spread one batch over two windows — the user must see exactly the
  postings in the table, in one place, in the table's order. Keep the old tabs only if the user
  explicitly asks to.
- **"Next 10" / "kolejne 10" means the next ten by the same sort order — nothing else.** Do not filter by track,
  topic or anything said earlier in the conversation, and do not reshuffle the list between batches.
  Rows the user has already decided on (applied, declined), rows set aside unreviewed
  (`skipped`) and postings closed by the employer (`closed`) drop out; everything else keeps its
  place.
- Show a batch only after the postings in it have been checked and scored. Opening unscored postings
  wastes the user's time.
- Show a batch only after its tabs have been checked for closed postings (next section) and for
  repeats of applied postings (the section after it).

## The batch window

The batch the user looks at opens in **one window of its own, the whole batch together, in the
table's order** — every batch: the first one of a scan, "next 10", a re-shown table, "open the
first 10", postings opened on request. This is the **presentation window**, the user's: CREK
shows postings there and does nothing else. Agents never open, close, select or navigate a tab
in it; their work — forms, login boards, CV previews, the scripts' own tabs — goes into **CREK's
work window** (`assets/crek-window.mjs work`, *Window* in the apply skill), and a scan's reading
into the scan's own window (*One browser window per scan* in the job-scan skill).

- **One window, the shared profile.** The batch opens in the shared, logged-in browser profile
  (chrome-shared without `isolatedContext`), because some postings show only to a signed-in user
  (LinkedIn, Indeed and the like) and the batch is never split: postings behind a login and
  postings without one sit in the same window. Every tab therefore has its `[N]`. Not the scan's
  window, not the work window, not the user's own window, not an isolated context.
- **The tab strip is the table.** Tabs run left to right in the order of the table's rows (the
  sort order, *The table* above), and their `[N]` numbers grow in the same order: the first row
  has the lowest number, the last row the highest. A batch whose tabs are out of that order, or
  spread over two windows, is a broken batch — like one with `—` in every Tab cell.
- **Open it with the script**, which does exactly that — deterministically, in one step:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/assets/crek-batch-tabs.mjs" open --rows - --replace <[N] of the old tabs> <<'JSON'
  [{"id": 1204, "url": "https://…"}, {"id": 1188, "url": "https://…"}]
  JSON
  ```

  `--rows` lists the batch **in table order** (`id`, `url` = `source_url`). The window comes from
  chrome-shared (CREK orders it: owner crek, purpose batch — since CREK 1.15): a new window in
  front, whose **first tab is chrome-shared's anchor page** (anchor `crek-batch-<time>-<random>`,
  printed as `window: …, anchor …`), on the virtual desktop and with the icon the user's
  chrome-shared config sets for every window. The rows follow the anchor, each a background tab at
  the end — put straight into that window through chrome-shared's tab-numbering extension,
  whatever window the user clicks into meanwhile — and the first posting is brought to the front.
  The anchor is not a row: it has no place in the table, and `check` counts it as the window's own
  tab. Without
  the extension the script checks after every tab the window it landed in, and one that lands
  elsewhere (the user clicked into another window) is closed and opened again, once — then the run
  is undone and exits 3: open the batch again. Tabs
  open one after another, each loaded before the next, with a random 2–4 s pause after a board the
  user is signed in to (more such boards with `--paced-hosts`) — the pace for showing a batch;
  browsing and reading those boards keep the 3–6 s of *Boards you are signed in to* in
  `ats-playbook.md`. It opens the pages as the browser tools do; on each tab, LinkedIn included, it
  only checks that the page has loaded (`document.readyState` over the tab's CDP session) and never
  reads the page's content or clicks anything. `--replace` closes the listed tabs once the new batch is open — the
  previous batch and every leftover of this session; never a tab the user opened. It prints `pos |
  [N] | #id | url` per row (`--json` too) and checks the result itself; the Tab column comes from
  its `[N]`. Exit 1: when chrome-shared's browser does not answer, any chrome-shared tool call
  (`list_pages`) starts it — run the command again; when chrome-shared is missing or older than
  1.10.0, the script says what to install or update and how — tell the user exactly that and wait.
  Never open a batch with `new_page`: that window would have no anchor, no desktop and no icon.
- **Changing a batch that is already open.** A row that drops out (a closed posting, a repeat of
  an applied one) is closed with `crek-batch-tabs.mjs close --tabs <N>`, and the posting that fills
  its place — the next one in sort order, so it sorts after every row — is added at the end with
  `open --rows … --append-to <[N] of the batch's last tab>`. Anything else that changes the order —
  a row added in the middle, a re-scored row, a re-shown table in a new order — **opens the batch
  again from scratch** (`open --rows <all rows> --replace <all old tabs>`), never tabs appended out
  of order.
- **Check before printing.** `node "${CLAUDE_PLUGIN_ROOT}/assets/crek-batch-tabs.mjs" check --tabs
  <the Tab numbers, in table order>` says whether they are one window, in table order, with no
  other tab in that window than its anchor (exit 4 and one `!` line per problem otherwise). A tab of someone else's
  in the batch window (another session's `new_page` landed there — CREK's own agents never put one
  there) is not closed: open the batch again. Print the table only after a clean check.
- **When the window closes.** The batch stays open while the user works through it. When the
  review is over — the user has ruled on the last batch, set the rest aside ("skip the rest"), or
  asks to close — close every tab of the batch (`crek-batch-tabs.mjs close --tabs …`): the script
  then closes the batch window too, once nothing but its anchor is left in it (it does the same
  for an emptied batch window of this session after `open --replace`). Then close the work window when nothing is left in it — `node
  "${CLAUDE_PLUGIN_ROOT}/assets/crek-window.mjs" close-work` closes it only when its anchor is its
  last tab and otherwise names what is still there (a form left for the user stays, and the window
  with it). Leave nothing of this session behind: no old batch, no scan's window, no empty
  window. If the user closes a window themselves, nothing breaks: the next batch opens a new one,
  the next `crek-window.mjs work` a new work window.

## Closed postings

A posting open at scan time can close before the user looks at it — LinkedIn postings close
within hours, and the page then says "No longer accepting applications" (PL "Kandydaci nie są
już akceptowani"). A closed posting in a batch wastes the user's time and reads as a broken
scan, so **right before printing any batch** — the first batch of a scan, "next 10", a re-shown
table, postings opened on request — after the tabs are open and their numbers re-read, check
every tab of the batch:

```bash
node "${CLAUDE_PLUGIN_ROOT}/assets/crek-closed-check.mjs" --tabs <every Tab number of the batch> --config crek.config.json
```

It only reads the tabs (their page text — no site API, LinkedIn included) and prints one
verdict per tab: `closed` with its evidence, `open`, or `unknown` (see *Closed postings* in the
job-scan skill). A LinkedIn tab is never `open`: without the closed phrase it is `unknown`. Then:

- **`closed`, row still `new` (or `skipped`)** → it is **not shown as a row**. Close its tab and
  fill its place with the next posting in sort order — added at the end of the batch window
  (*Changing a batch that is already open* in *The batch window*), checked the same way — so the
  batch still holds open postings only, in table order. Under the table, in the section `report.section.closed`
  (EN *Closed by the employer — taken out of the batch* / PL *Zamknięte przez pracodawcę —
  wyjęte z partii*), list each one on a line: `#1188 Adatum — SysOps Engineer:` followed by
  `report.value.closed` (EN `closed — no longer accepting applications (checked 30.10 14:20)` /
  PL `zamknięte — nie przyjmuje już zgłoszeń (sprawdzone 30.10 14:20)`; `{checked}` is the
  `checked_at` of the check, as `DD.MM HH:MM`). Omit the section when nothing closed.
- **Record it in the pipeline** right away: `status=closed`, and append to `notes` the date,
  `note.closed` from i18n.json and the evidence (EN `30.10.2026: closed — no longer accepting
  applications (checked 30.10 14:20); "No longer accepting applications"` / PL `30.10.2026:
  zamknięte — nie przyjmuje już zgłoszeń (sprawdzone 30.10 14:20); …`), with `crek-db.mjs jobs:update`
  and `jobs:append` (`database.md` in this directory).
  `closed` is the employer's stop, so it is neither `declined` (the candidate's no) nor
  `rejected` (the employer's no to the candidate) nor `skipped`: it never counts against the
  company, and it keeps the posting out of "next 10" and "what is open" so it does not come back.
  A later scan that finds the same URL active again brings the row back to `new` (job-scan,
  step 6).
- **`closed`, row already `applied` or later** → the status stays (the application exists); in a
  list of sent applications put `report.value.closed` in Comments.
- **The copy stays.** A closed posting's `posting_text` is never replaced by the closed page:
  the copy made while it was open is what the user and later comparisons go by.
- **`unknown`** → look at the tab yourself (snapshot or screenshot) before printing and judge
  what the page says; if it is closed in any wording, handle it as above. A LinkedIn tab is read
  in the browser like any other (*LinkedIn* in the job-scan skill); never a script or an API call
  of your own.
- **`open`** on a board judged by its phrases alone (the reason says *fast path*) → the script
  only knows some wordings: skim the tab's text, and if it says the posting no longer takes
  applications in other words, it is closed. Never add the wording to `boards.json`, the
  script or the config — it is recognised by reading.
- **No browser to check with** → say so in one line above the table; never skip silently.

A batch printed without this check, or with a closed posting as a normal row, is a broken batch,
like one printed with `—` in every Tab cell.

## Repeats of applied postings

The same recruitment comes back through another board: #1204 Northwind on LinkedIn is #812
Northwind from pracuj.pl (same `JOB-7K2QX`, applied 22.10); #1131 Fabrikam on theprotocol is #874
from justjoin; #956 Tailspin is #503 (same Traffit form 48213). Printed as ordinary rows with a hint
in Comments, such repeats make the user rule on — and ask to send — applications already sent. So **right before printing any batch**, together with the closed check, every row that has
a `!` likely-same hit (or a possibly-same-client suspicion) on an entry with status `applied`,
`interview`, `offer`, `declined` or `duplicate` (followed through `duplicate_of_id` to the entry
holding the decision) is resolved first:

```bash
node "${CLAUDE_PLUGIN_ROOT}/assets/crek-dedupe-check.mjs" --tabs <every Tab number of the batch> --config crek.config.json --open-earlier
```

It reads each tab (page text — on LinkedIn the posting's own panel — and the links behind "Apply" /
"Aplikuj"; no site API), maps the tab to its pipeline
row by URL (`--tabs 306=1169` names it), extracts reference numbers and ATS form ids
(`assets/crek-refs.mjs`, see *Reference numbers* in the job-scan skill), runs `crek-match.mjs` and
prints one verdict per tab with the note to record. `--open-earlier` opens the earlier entry's
page in one tab of its own when that entry stores no refs, and closes it — except a LinkedIn
page, which it never opens (a warning names the entry: compare its refs yourself, on the page in
the browser). An earlier entry with a copy of its text (`posting_text`) is compared by the copy —
its page is not opened at all, and a page that is gone no longer leaves the comparison blind. LinkedIn's external Apply is a button without a link,
so for a LinkedIn tab the apply target is not read; when it matters (a `!` hit on an applied
entry), click Apply, read the employer's URL and pass it to `crek-match.mjs` as `apply_url`.
Read only. Without a browser, `--ids <row ids>` decides from stored data. Problems (no such row,
no tab, what could not be read) are printed after `!` / in `warning` — never part of the note
to record. Then:

- **`duplicate`** — a reference number, an ATS form / job id or the URL is shared with an earlier
  entry (the same form id in apply targets counts as equal). **Not a row.** Record
  `status=duplicate, duplicate_of_id=<earlier>` and append to `notes` the dated note the script
  prints with its evidence (EN `30.10.2026: hard duplicate of #812 Northwind (applied 22.10) —
  shared: JOB-7K2QX, greenhouse:7712345 (checked 30.10 20:52)` / PL `30.10.2026: twardy duplikat
  #812 Northwind (applied 22.10) — wspólne: …`), close its tab and fill its place with the next
  posting in sort order, added at the end of the batch window and checked the same way. List it under the table in *Already in the
  pipeline* with `report.value.same_posting`.
- **`in_pipeline`** — not provably equal, but the same company/agency and the same normalised
  title as an entry applied to (`applied`, `interview`, `offer`), or the same text (95% or more in
  common, both ways). **Not a row either**: the
  status stays, close its tab, fill its place, and list it under the table in *Already in the
  pipeline* (`report.section.in_pipeline`) with id, status and date, worded with
  `report.value.likely_same_posting` (PL `#1131 Fabrikam — najpewniej to samo ogłoszenie co #874
  Fabrikam, applied 27.10`). Append the printed note to its `notes` so the next batch skips it too.
- **`keep`** — everything else: a `!` hit on a `new`, `skipped` or `declined` entry stays in the
  table as today, with its template comment in Comments (`report.value.likely_same_posting`,
  `report.value.previously_skipped`). A text only **similar** to an applied entry's (80–95%, or one
  inside the other — an agency's intro and footer around the same client text) is `keep` too: the
  posting **stays a row of the batch**, with the printed note in Comments
  (`report.value.same_body`, "most likely the same posting as #503 (88% of the text) — your call"),
  so the user decides on it in the table.
- **`unknown`** (no tab, an error) → check the posting yourself before printing.

Never put a posting in front of the user for a decision when an entry for it was already applied
to without saying so first (a similar text says so in Comments) — in the table that means it is not there, it is in *Already in the
pipeline*. A posting the user explicitly asks about anyway is answered with that entry first.

## User commands

Typical wording, side by side. These are examples, not a vocabulary: the user's own wording in any
language counts — recognise the intent, whatever language the user writes in and whatever
`presentation.language` says.

| Intent | EN | PL |
|---|---|---|
| next batch, same order | "next 10", "next" | "kolejne 10", "następne" |
| another batch size | "show 5", "next 20" | "pokaż 5", "kolejne 20" |
| ruling on a batch | "send 395, decline the rest" | "395 wyślij, reszta odrzuć" |
| set the rest aside unreviewed (`skipped`, no decision) | "skip the rest", "ignore the rest" | "pomiń resztę", "zignoruj resztę", "nie przeglądamy reszty" |
| nothing from this batch | "none of these" | "z tego nic" |
| close the batch | "close" | "zamknij" |
| show a finished scan | "show the scan results" | "pokaż wyniki skanu" |

**Skip is not decline.** "Decline the rest" sets `status=declined` — the candidate's no to those
postings. "Skip the rest" sets `status=skipped` for the rest of that list (not only the shown
batch), with the date and `note.skipped` (EN `skipped without review` / PL `pominięte bez
przeglądu`) appended to `notes` — the candidate did not look at them, so nothing was decided. Skipped rows leave "next 10" and "what is open" like
decided ones, but a later scan that meets the same posting brings it back as new (job-scan skill,
step 6). Ambiguous wording → ask which one.

## The posting's text — a second chance

A row the scan could not copy (`posting_text` empty — a refused copy, a board the copy did not
reach) gets its copy while its tab is open in the batch anyway: right after the closed check, for
every row of the batch whose verdict is not `closed` and whose copy is missing (`crek-db.mjs
jobs:list --ids <the batch's ids> --fields id,has_posting_text` says which, without reading any
copy), `node "${CLAUDE_PLUGIN_ROOT}/assets/crek-posting-text.mjs"
capture --tabs <N>=<id>,… --config crek.config.json` — read only, straight into the row; LinkedIn
tabs one at a time (*Boards you are signed in to* in `ats-playbook.md`). A row that already has a
copy is never re-copied in the batch.

## Silent applications

At every review of the pipeline — "what did we send", "status of applications", a summary of what
is open — and before the report of a scan, check for applications the other side has gone quiet
on:

```bash
node "${CLAUDE_PLUGIN_ROOT}/assets/crek-silence.mjs" --config crek.config.json
```

It lists the `applied` / `interview` rows with no word from the other side for
`pipeline.silence_after_days` (21 when not set) or more days — counted from the later of their last
contact (a reply, a meeting, a `←` line), our application and a material we sent (`→`); our
reminders (`↻`) never restart it, and a date ahead (a meeting, a date they gave) holds it — and
what `pipeline.silence_status` makes of them. A row with a date without a year in its logs is only listed
with a warning and never changed — `--fix-dates` (below) gives those dates a year first. Read the
`communication` of each listed row: when the last contact from the other side is newer than the
date shown (a call nobody marked), it is not silent — leave it. For the rest, with `silence_status` `rejected` or
`closed`, run `crek-silence.mjs --config crek.config.json --apply <ids> --confirmed` (`--confirmed` is your word that you read each row's log; dates are read anywhere in `communication`, `meetings` and `notes`, but a call nobody wrote down is not there): the status changes and a
dated note goes into `notes` (`note.silent_rejection`, EN `21.11.2026: silent rejection — no reply
since 25.10 (3 weeks)` / PL `21.11.2026: ciche odrzucenie — brak odpowiedzi od 25.10 (3 tyg.)`;
`note.silent_closed` for `closed`). A silent rejection is a rejection: it counts in
`criteria.blockers.exclude_rejecting_companies` like any other. Tell the user what was closed —
under the table, in `report.section.silent` (EN *Closed after silence* / PL *Zamknięte po ciszy*),
one line per row: `#812 Contoso — SRE: <the note>`. With `keep` nothing is changed; the rows are
listed there as quiet for so many days. Rows closed for silence before crek 1.13 stay as they are.

**Dates without a year** (older logs: `18.11: call`) are never guessed. `crek-silence.mjs --config
crek.config.json --fix-dates` proposes a year for each from its context — the entry date of its own
line ("03.11.2026: … (skan 30.10)"), else of an earlier line, else the row's `updated_at` — a date
lying in the past of that moment (or a little after it; further only when announced: a meeting,
"odezwiemy się po …"), and marks the ones it is unsure of; numbers are never dates ("5.2", "10.5k",
"150.11 PLN", "Python 3.11"), a range gives both ends; show them to the user, then
`--fix-dates --apply <ids> [--year <id>=YYYY] --confirmed` writes them, after saving the fields as
they were into `tmp/crek-backups/dates.<date>.json` (0600). A one-time step of the 1.13 upgrade.

## Scan summary

A finished scan opens its report with one table of the boards it searched — what the search
covered and what it brought, board by board — **above** the first batch's line and table. Only
after a scan; a later "next 10" or a re-shown table does not repeat it. The columns, with headers
from `assets/i18n.json` in the presentation language:

| EN | Board | Viewed | Passed the filter | Admitted after analysis | Rated 9+ |
|---|---|---|---|---|---|
| PL | Portal | Obejrzane | Przeszły filtr | Dopuszczone po analizie | Ocena 9+ |

- **Board** (`report.col.board`) — the board's `name` from the effective board list.
- **Viewed** (`report.col.viewed`) — every posting the collectors saw on that board within the
  scan's window: each entry of the result lists, counted once, whether it was dropped at title
  level or not.
- **Passed the filter** (`report.col.collected`) — those that passed title-level triage (job-scan,
  step 4) and went on to the archive check and the deep read.
- **Admitted after analysis** (`report.col.admitted`) — those recorded as `new` (or brought back
  to `new`) after the deep read: the postings now in the user's list. Hard duplicates and closed
  postings are not admitted.
- **Rated 9+** (`report.col.top`) — admitted postings with a score of 9 or 10.

The last line is the total (`report.value.total`, EN *Total* / PL *Razem*); the heading is
`report.section.scan_summary` (EN *Scan summary* / PL *Podsumowanie skanu*). Boards sort by the
last column, then by admitted, then by viewed, highest first. `—` means the board's collector
reported no counts. Never count by hand — print what the script prints:

```bash
node "${CLAUDE_PLUGIN_ROOT}/assets/crek-scan-summary.mjs" --config crek.config.json --counts - --ids <every admitted row id> <<'JSON'
{"crek_scan_counts": [{"board": "justjoin", "viewed": 64, "collected": 11}, {"board": "nofluffjobs", "viewed": 41, "collected": 6}]}
{"crek_scan_counts": [{"board": "linkedin", "viewed": 25, "collected": 4}]}
JSON
```

`--counts` takes the counts every collector reported (*Counts for the scan summary* in the
job-scan skill), pasted as they came — one `{"crek_scan_counts": …}` line per agent (one JSON
array of them works too; a line with report text around the JSON is read; a broken line or entry
is skipped with a warning and the rest is counted; boards by `key`, a name in other case or
punctuation is matched to its key); `--ids` the rows step 7 recorded as `new` or brought back to
`new`. Their board and score are read from the pipeline. A warning on stderr — a `source` that is
not a board's name, a board without counts, more admitted than passed the filter — is fixed
before printing (correct the row's `source` with `jobs:update`) or named under the table.

## Below the table

Section headings come from `report.section.*` (EN *Already in the pipeline*, *Verdict*,
*Boards scanned*, *Dropped at title level* / PL *Już w pipeline*, *Werdykt*, *Przeszukane
portale*, *Odrzucone po tytule*).

**Closed by the employer — taken out of the batch** (`report.section.closed`) — directly under
the table, only when the closed check took something out (see *Closed postings*): one line per
posting, `#id Company — Title: report.value.closed`. At scan time a closed posting goes into
*Dropped at title level* instead, with the same value as its reason.

**Boards scanned** — one line per board used: its name, then the stop rule applied and why the
reading stopped (*How far to go on each board* in the job-scan skill), worded with
`report.value.stop_time_filter`, `report.value.stop_relevance_drop`, `report.value.stop_date_order`,
`report.value.stop_order_broken`, `report.value.stop_limit` or `report.value.low_quality_search`
(EN `justjoin.it — time filter 7 days: the whole filtered list read (64 postings)`; PL
`Himalayas — niska jakość wyszukiwania (sortowanie nie ściśle po dacie, brak filtra czasu):
przeczytane 120 ofert, tyle, ile realnie się dało`); a board stopped by a block says so instead,
with the browsers tried. Then, on its own line under
`report.section.boards_disabled` (EN *Skipped — disabled in config* / PL *Pominięte — wyłączone
w configu*), the boards in `boards.disabled`. Omit that line when nothing is disabled.

**Already in the pipeline** — hard duplicates (the same URL, reference number or application-form
id), with id, status and date: EN `#37 Acme Talent DevOps/SRE — interview 18.09, the same posting` / PL
`… — interview 18.09, to samo ogłoszenie` (`report.value.same_posting`); and likely repeats of an
entry applied to (`in_pipeline` from *Repeats of applied postings*), worded with
`report.value.likely_same_posting` (PL `#1131 Fabrikam — najpewniej to samo ogłoszenie co #874 Fabrikam,
applied 27.10`). A `skipped` entry is never listed here: it goes back into the table as a new
posting with `report.value.previously_skipped`. A likely-same posting of a `new` / `skipped` /
`declined` entry, or a suspected repeat through another agency whose refs differ or are unknown
and whose earlier entry was not applied to, stays in the table, with the earlier entry in
Comments.

**Verdict** — two or three sentences, not a paragraph per posting. What to attack first and why,
what needs a decision from the user, what has a deadline.

## What not to do

Do not pad the table with columns the user did not ask for. Do not replace a missing value with a
guess — `not disclosed` / `nie podano` is information, an invented range is not. Do not hide a
posting that fails a blocker or give it a section of its own: as `scoring.md` says, it is a row
like any other, with the failed blocker first in Cons and the lower score it costs — the user
decides whether the blocker really ends it.
