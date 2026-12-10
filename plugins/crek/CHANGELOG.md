# Changelog

## 1.15.0 — 2026-12-10

The batch window comes from chrome-shared too. **Needs chrome-shared >= 1.10.0.**

- **The batch of postings opens in a window ordered from chrome-shared** (`crek-batch-tabs.mjs
  open`): `chrome-shared-window open --owner crek --role batch --name <time>-<random> --scope browser
  --shared --front`. The window comes in front, as before, but its first tab is chrome-shared's
  anchor page (owner crek, purpose batch), and it gets the virtual desktop and the icon of the
  user's chrome-shared config like every window (the icon says CREK). The rows follow the anchor
  in table order, the first posting is brought to the front at the end. The batch logic stays in
  CREK: table order, `check` (the anchor counts as the window's own tab), `--append-to`,
  `--replace`, the pace on signed-in boards. A batch window of this session left with nothing but
  its anchor (replaced, ruled on, closed tab by tab) is closed by the next `open` or `close`.
  When the rows cannot be kept in the window, the whole window goes again (exit 3, as before).
- **No `new_page` fallback for a batch any more**: chrome-shared's browser not answering → start it
  with a chrome-shared tool call and run again; chrome-shared missing or older than 1.10.0 → the
  script says what to update. `crek-batch-tabs.mjs` uses chrome-shared's ports only (never 9222).
- **A session that loaded a skill before an update finds the new way by itself.** A skill's text
  carries the path of the CREK version it was loaded from, and the old version's scripts stay on
  disk; a new `PreToolUse` hook on Bash (`hooks/stale-scripts`, plain sh, a few ms) refuses a
  command that runs an older installed CREK's scripts and tells the session to load the skill again
  — nobody has to tell it that CREK changed. Every skill says so under *Plugin root*.
- Requirement raised to chrome-shared >= 1.10.0 (`plugin.json` dependency, `crek-config-check`,
  `crek-window.mjs`, `crek-batch-tabs.mjs`). Migration step 1.15.0 (info).

## 1.14.0 — 2026-12-10

CREK's windows come from chrome-shared. **Needs chrome-shared >= 1.9.0** — a hard requirement.

- **chrome-shared >= 1.9.0 required.** `plugin.json` declares the dependency with a version range
  (`{"name": "chrome-shared", "marketplace": "claudeholic-plugins", "version": ">=1.9.0"}`): Claude
  Code installs chrome-shared with CREK and keeps CREK disabled while an older one is installed.
  CREK checks it itself as well (the version in the `plugin.json` next to the `chrome-shared-window`
  on `PATH`): `crek-config-check.mjs`, which every skill starts with, reports an older or missing
  chrome-shared as an error with what to run (`claude plugin update
  chrome-shared@claudeholic-plugins`, then `/reload-plugins`), and `crek-window.mjs` refuses with the
  same message. **No fallback**: the skills no longer open CREK's windows with `new_page` when the
  script cannot — they stop and tell the user.

- **The work window and the scan windows are ordered from chrome-shared**, the one place that
  opens windows with an anchor: `assets/crek-window.mjs` asks `chrome-shared-window open --owner
  crek --role work --scope browser --shared` (one work window for every session, as before) and
  `--owner crek --role scan --name <the scan's name> --scope browser --isolated` (one isolated window
  per scan, as before), and prints chrome-shared's answer. The commands (`work`, `scan`,
  `close-scan`, `close-work`, `status`) and their output stay; `work` and `scan` add the line
  `chrome-shared anchor: <id>`. CREK no longer opens windows or anchor pages of its own
  (`crek-work-anchor.html` and `crek-anchor.html` are gone).
- **Fixed anchor ids**: `crek-work` and, for a scan, its own name (`crek-scan-YYYYMMDD-HHMM`). The
  first tab of both windows is chrome-shared's anchor page — owner crek, the purpose, the session
  that opened it. The windows work whatever chrome-shared's `window.mode` is (anchors off too).
- **Agents get the usual chrome-shared anchor line.** The prompts of the collecting, deep-read and
  login-board agents of a scan and of parallel application agents (job-scan, apply) carry
  `chrome-shared anchor: <id>`; the agents open tabs with `chrome-shared-window tab --anchor <id>`
  and close them with `chrome-shared-window close-tab` (not `close_page`). So chrome-shared's rule
  "an agent without an anchor asks for one" is met, and it no longer stops CREK's agents. When the
  window is gone (exit 3: closed, a browser restart), an agent runs `crek-window.mjs work` / `scan
  --name …` once — it reopens the window under the same id — and goes on, as before.
- **Windows of an older CREK** (anchor pages `crek-work-anchor.html`, `crek-anchor.html?scan=…`)
  are recognized by chrome-shared as `crek-work` / `crek-scan-…` and used until they are closed.
- The batch window (`crek-batch-tabs.mjs`: table order, `check`, `--append-to`, `--replace`) is
  unchanged and still has no anchor.
- **Ports**: with `CS_CHROME_PORT` set, CREK's scripts (`crek-window.mjs`, `crek-cdp.mjs`) try only
  that port and `CS_PROXY_PORT` — never 9226 / 9227 / 9222 behind its back (a test browser on
  another port can no longer fall through to the user's).
- Migration step 1.14.0 (info): update chrome-shared together with CREK.
- **Docs**: README (EN/PL, *Operating system* and the requirements table) — CREK with
  `chrome-shared` works under WSL, confirmed by a user in December 2026; it no longer says
  "should work, but has not been tested". *CREK's windows* and the requirements table describe the
  windows ordered from chrome-shared (>= 1.9.0).

## 1.13.2 — 2026-11-22

- **A posting that redirected is not copied** (`assets/crek-landing.mjs`, in the copy gate of
  `crek-posting-text.mjs` — every path: `capture --urls`, `capture --tabs` of the scan, apply and
  report). An expired posting often lands on the board's home page, a list, a search, the
  company's page or an error page without saying "closed"; a backfill on a real pipeline kept such
  pages as the copy of 47 rows (and some 20 more of lists and error pages). Now the page's final URL
  is compared with the URL opened and the row's `source_url` / `apply_url`: the same address up to
  the scheme, `www.`, a trailing slash and the query, the same canonical URL, or another path of the
  site that keeps the posting's id (`/szczegoly/praca/…,oferta,<id>` → `/praca/…`, `/j/<id>` →
  `/<company>/j/<id>`) is the posting; a page that itself looks like one posting (a short link
  resolved, an aggregator handing over to the employer's ATS) is kept with a warning. A home page
  (`/`, `/pl`), an error page (`?error=true`, `?not_found=true`, `/404`, `/offer-not-found/…`), a
  page above the posting (the company, the list), a list or search (`/jobs`, `/careers`,
  `…-jobs`, `?q=`) or an unrelated page is refused: `refused`, code `redirected`, the final URL in
  `final_url` — never kept, not even with `--keep-closed`. A tab copied without its row is checked
  by its address alone. A copy that reads as a home page or list (two of its phrases — "Post a
  job", "Dodaj ogłoszenie", "43,726 jobs posted" — and no JobPosting data) is refused as `landing`.
- **`crek-posting-text.mjs audit`** (read only): the copies that read as a home page or list, and
  groups of 3+ rows of a site with the same text under different URLs — ids, never the texts.
  **`clear --ids … --confirmed`** removes copies on the user's word, after a backup
  (`tmp/crek-backups/posting-text.<date>.json`, 0600, the newest 10 kept).
- Upgrade step for 1.13.2 (`migrations.json`): run the audit, the user decides what to clear.
- New tests `landing.test.mjs`; `posting-text.test.mjs` with redirect fixtures, audit and clear.

## 1.13.1 — 2026-11-22

- **Dates in the logs, one definition** (`assets/crek-dates.mjs`, used by `crek-silence.mjs` for the
  silence count and `--fix-dates`). A date without a year is only a day and a two-digit month
  standing on its own — never a decimal, a version, an amount or an address ("Fable 5.2",
  "10.5-11.7k", "150.11 PLN", "1.11.6", "Python 3.11", "10.10.1.1"); a range "27.08-26.09" gives both
  ends. A tested run of 1.13.0's `--fix-dates` on a real pipeline (nothing written) read such
  numbers as dates and moved past dates into the next year.
- **The year of a date without one comes from its context**: the entry date of its own line
  ("03.11.2026: … skan 30.10"), else the entry date of an earlier line of the same log (a date that
  opens a line is the next entry: on or after the one before), else the row's `updated_at`. A date
  lies in the past of that moment, or at most 45 days after it; up to 92 days only when announced
  (in `meetings`, or after "meeting", "deadline", "do", "odezwiemy się po" …). A full date further
  in a line is content, not the moment of writing. The year is certain unless the date is more
  than two weeks ahead with nothing announcing it, or more than ten months before the row last
  changed. On the same pipeline: 1055 proposals, 1054 certain, 1 uncertain, all in the right year
  (1.13.0: 928, none certain, 59 of them outside 2026). A date with its year is never touched.
- Upgrade step for 1.13.1 (`migrations.json`): run `--fix-dates` again; anyone who applied 1.13.0's
  proposals restores the fields from `tmp/crek-backups/dates.<date>.json` first.
- New tests `dates.test.mjs`; `silence.test.mjs` follows.

## 1.13.0 — 2026-11-21

### Upgrading to 1.13.0

Claude Code runs nothing when a plugin is updated, so from 1.13.0 the config says which CREK
version it was last brought up to (**`crek_version`**; none — a config from before 1.13.0) and the
plugin ships **`assets/migrations.json`**: per version, every step of an upgrade — config fields
changed or removed, new settings to decide (asked with the same questions as the bootstrap
interview, `question.*` in `i18n.json`), the database (`crek-db init` for `posting_text`), the
http-api server (the API token, the `ALTER`, the new `api.php`) and one-time proposals (rebuilding
the skill inventory, copying older postings' texts). `crek-config-check` lists the steps between
the config's version and the plugin's, each marked done / todo / check / n/a (`--json` for what to
do); every skill then goes through them with the user and ends with `crek-config-check.mjs
--mark-migrated`, which sets `crek_version`. Deferred steps do not block anything; the check
reminds of them until the version is set. Before anything changes, `--backup` (and
`--mark-migrated` itself) copies the config and a SQLite database file into
`<config dir>/tmp/crek-backups/` (mode 0600) and prints the paths (`crek-cv-master export
--write-master` keeps the PDF it replaces there too; a SQLite database is copied with `VACUUM
INTO`, consistent while another session writes; only the newest 10 backups of a file are kept; config-check warns when git would pick up
`tmp/crek-backups/`, `tmp/crek-postings/` or `crek-upload/`); a MySQL or http-api database
is backed up as its step says. New configs get the current version from the interview. New
module `assets/crek-migrations.mjs`.

### The posting's own text in the pipeline — `posting_text`

- **New column `jobs.posting_text`**: the posting as the employer wrote it, copied from the page
  by a script — never retyped by the model — in the "CREK posting text" format
  (`assets/crek-posting-format.mjs`): paragraphs and line breaks, `**bold**`, `*italic*`, `- ` /
  `1. ` lists, `## headings`, table rows with ` | `, links as their text only, no HTML. At most
  100 000 characters, with a mark where it was cut. `description` stays the summary and analysis.
  The copy outlives the posting: comparisons, a recruiter's question and an interview a month
  later go by it.
- **New script `assets/crek-posting-text.mjs`**: `capture --tabs N[=id]` reads an open tab (read
  only — no click, no navigation; on LinkedIn "See more" is clicked by hand first) and writes the
  copy into the row or into an intermediate file under `<the config's directory>/tmp/crek-postings/`;
  `capture --urls` copies a list of postings in one tab of its own, with pauses (never a LinkedIn
  page — those are opened by hand); `store --ids` moves the files into the rows recorded;
  `prune` clears what is left. The container comes from the board's `posting` entry in
  `boards.json` (new; LinkedIn, justjoin, nofluffjobs, pracuj.pl, theprotocol), else from the
  page's JSON-LD, else from a heuristic, recorded as `method: heuristic`. A closed page, a login
  wall, a CAPTCHA or a text too short is refused, never stored. pracuj.pl: a space after every
  element, so neighbouring words no longer glue together. The DOM walker is
  `assets/crek-posting-walker.mjs`.
- **When it is copied**: in a scan's deep read (the assessors and the login-board agent, before
  they leave a posting's page; stored after `jobs:add`), in apply (before the form, and stored
  before the status becomes `applied`) and in the report as a second chance for rows without a
  copy. LinkedIn postings are always read in the browser, where the copy is made — the
  `linkedin-mcp` tools are for searching, messages and profiles (the bootstrap interview says so
  now, in Polish and English).
- **One posting, one text.** The same text met again changes nothing. Under the same URL, an
  almost identical text (≥ 95% shared) is the same posting after an edit — a hard hit with the same
  company (`match.same_url_edited`), or with another intermediary when there is a sign of one
  client (`match.same_url_same_client`: the same hiring company, or one side's company named in
  the other's text). 80–95%, or no sign of one client: `!` for the user to decide
  (`match.same_url_unsure`). A clearly different text under the same URL is a separate posting
  with a row of its own — no longer a hard duplicate (`!` `match.same_url_other_text`). Without a
  copy on one side the same URL stays `!!` as before; a shared reference number stays hard, and
  the row's first copy stays.
- **Comparisons read the copies** (`crek-match.mjs`, `crek-dedupe-check.mjs`), always in the plain
  form, so formatting changes nothing: reference numbers in an earlier row's copy count (with a
  barrier — a number in the copies of more than three rows with different titles is a footer, at
  most a weak hit), and a new signal, the share of the text two postings have in common (5-word
  shingles, boilerplate left out, containment ≥ 0.8), marks `!` "most likely the same posting" —
  never a duplicate by itself, the user decides (`report.value.same_body`). New candidate fields
  `text_file` and `id`; new `--json` fields `body_similarity`, `same_body`,
  `same_url_other_text`, `same_text`, `unchanged`, `reuse_score`. `crek-dedupe-check.mjs` no
  longer opens an earlier entry's page when its copy is there (a page that is gone no longer
  blinds it) and warns when an earlier entry has no copy.
- **`crek-db.mjs`**: `posting_text` is never in `jobs:list` / `jobs:get` output unless `--fields`
  names it (a test keeps it that way — the skills read that output into the model's context);
  `jobs:posting ID [--set FILE|-]` reads and writes the raw text; `--search … --in-posting`
  searches the copies (in their plain form), plain `--search` does not; `info` reports the column;
  text that looks like HTML is refused, whitespace normalised. **Migration**: `init` adds the
  column to a database from an older crek (SQLite: `ALTER TABLE`; MySQL / MariaDB: `schema.sql`
  checks `information_schema` and alters only when it is missing) and is safe to repeat; until
  then every read works and a write of the column says to run `init`.
- **`api.php`** stores the column (same limit, same HTML refusal, 409 when the database lacks it),
  leaves it out of `GET jobs` unless `with=posting_text`, searches it with `in_posting=1`, and
  says what it supports in `GET stats` (`features`). `crek-db.mjs` sends `posting_text` only to a
  server that says so — an older `api.php` would drop it silently. The ALTER for a hosted install
  is in `assets/crek-php/README.md`; the UI neither shows nor edits the column.

- **What changes from day to day is not part of the copy**, and no comparison is exact: the
  LinkedIn top card gives five fields only (title, company, location, work mode, rate — never
  "posted N days ago", the number of applicants, Premium blocks); each board's `posting.drop_lines`
  (new in `boards.json` and the schema; pracuj.pl: "ważna jeszcze N dni", vacancy counters) and a
  generic list (relative publication times, applicant and view counters) drop such lines. Every
  comparison of two texts — `crek-posting-text.mjs` (`store`, `capture N=id`), `crek-match.mjs`,
  `crek-dedupe-check.mjs`, the reuse of a score — uses the same thresholds
  (`crek-posting-format.mjs` `compareTexts`): 95% or more in common is the same posting (status
  `same`, the first copy stays), 80–95% is for the user (`unsure`), below is another text
  (`different`). Boilerplate shingles are counted across postings with different titles, so a
  posting saved in several rows no longer turns into boilerplate itself.
- **The copies are read in bulk by scripts only**: `jobs:list --ids … --fields id,has_posting_text`
  says which rows have one without reading any; SQLite and `api.php` no longer read the column for
  a list at all (only the table's other columns); an http-api sends the copies in pages of 200
  (`limit` / `offset`, feature `paging`), so a comparison does not depend on the server's PHP
  memory; a test keeps every skill from listing `posting_text`. The comparing agent reads only the
  two texts of each pair (`tools: Read, Bash`), and only for pairs the scripts leave unsure; its
  "yes" records the new address on the row (`ALSO: <url>` in `notes`, read by `crek-match.mjs`).
- `jobs:posting --set` stores nothing from an empty input, and neither it nor `jobs:update`
  replaces an existing copy without `--force`. `store` never takes an intermediate file older than
  48 h; a scan ends with `prune --older-than 6h`. `capture --keep-closed` keeps the text of a page
  that says the posting is closed (the backfill of rows applied to needs it).

- **"The same text" is symmetric**: 95% or more in common in both directions (shared shingles /
  the larger set) — a section added or cut, or a fragment against a full copy, is a change (read
  and scored again; for a stored copy `unsure`, the user decides, `store --force` replaces it);
  containment (one text inside the other) only marks "most likely the same" for the user. Texts
  under a known URL are compared only for rows without a decision (`new`, `skipped`); on any other
  row the same URL is a duplicate as before. An address the comparing agent tied to a row (`ALSO:`
  anywhere in its notes) is a hard hit whoever posts it. A text only similar to an applied
  posting's stays a row of the batch with a note (`keep`), no longer under the table.
  A new text that holds the old one with more added (a new section) is a change read and scored
  again at once (`same_url_extended`), and the row's copy is then replaced by it. Through an
  `ALSO:` address the texts are not compared, only the rate. Boilerplate is counted per distinct text. `crek-match` reads the copies only when a candidate
  has a text or reference numbers. The comparing agent has the Read tool only: the session writes
  the row's copy to a file for it.
- LinkedIn top card: pills drawn as buttons, Polish work modes ("Zdalnie"), a bare city; the copy
  says which of the five fields it did not find. A board selector that caught a small piece no
  longer ends in a refusal: JSON-LD and the heuristic are tried. `--in-posting` over http-api
  searches the plain form (the copies in pages). `api.php` quotes column names and falls back to
  `j.*` when it cannot read them. Two quoted tags in a posting are no longer "HTML".

### Search by URL (fix)

- `jobs:list --search` did not find a posting by its URL (a LinkedIn posting number) on the
  http-api backend, although `database.md` said it searches both URLs: the server's `api.php` was
  older than the plugin's and searched titles and companies only. `crek-db.mjs` now asks the
  server (`GET stats` `features`) and, when it does not say `search_urls`, runs the search over
  the full list itself — the same columns as on SQLite and MySQL. Tested against a stand-in for
  the old server.

### CVs: built anew, checked before they leave the disk

- **Every CV is built anew for its posting** from the plugin's template and the master CV (with
  `profile_inventory`, within `cv.rules`). The directories in `cv.dir` are the archive of what was
  sent, never templates: apply no longer looks for "a variant that fits", never copies from
  one, and never sends one of their PDFs again — to the same company either. **`cv.build_template`
  is removed** (schema, skills); `crek-config-check` warns when it is still set.
- **Bans have one home, `cv.rules`**: an item is prose, or `{"rule", "forbid": [phrases],
  "since"}`. A `forbid` phrase is literal, case-insensitive, at word edges (`{"regex": …}` is
  accepted as an advanced form). **New script `assets/crek-cv-check.mjs`** checks a CV's visible
  text against them — before the PDF (`html-to-pdf.mjs --config … --job ID` refuses to print on a
  hit), before the user sees the CV (with `--text` for the model's review against the rules in
  words) and right before `upload_file` (`--upload`: the very PDF built and checked for this job,
  not sent before, built from today's master CV and rules, a neutral file name and Title; exit 1
  ban, 3 stale, 4 not that file). `--mark-sent` after the confirmation page. Text hidden with CSS
  counts like visible text. A CV not meant for one posting is built and checked the same way with
  `--job general` (in `cv.dir/General_<YYYYMMDD>`), never uploaded for a posting.
- **Stamp `crek-build.json`** next to every PDF (`html-to-pdf.mjs` writes it): the checksums of the
  master CV (and its source document), of the rules, the HTML and the PDF, the job, the check's
  result, `sent_at`. Any change of the master CV invalidates a CV built and not sent: it is built
  again. No audit of CVs sent earlier.
- **`html-to-pdf.mjs` falls back to `browser.pdf_command`** (headless) when chrome-shared does not
  answer — through the same gate and with the same stamp; a PDF printed by hand has no stamp.
- **`cv.master_source`** (new): the `.doc` / `.docx` / `.odt` the candidate edits. **New script
  `assets/crek-cv-master.mjs`**: `status` (is the source newer than the PDF?), `export`
  (LibreOffice, `--write-master` to replace `cv.master`), `text` (for `crek:profile`).
  `crek-config-check` warns when the source is newer.
- **`cv.language`** (new): the CVs' language — a code (English when not set), `posting` or `ask` —
  apart from the reports' language. **`cv.photo`** (new): the photo copied into each CV's directory.
- **The CV and the skill inventory change together**, both ways, only on the user's word
  (`crek:profile`): a changed CV shows what it does to the skill list before anything is written,
  and a claim the CV dropped is offered as a ban in `cv.rules`; a change to the skill list starts
  with the question whether the CV changes too.
- `build_cv.py`: content only from the master CV, `BASE = "plugin-template"`, the photo from
  `cv.photo`. The upload copy goes to `crek-upload/<cv_dir>/` in the workspace, not its root.

### Scoring

- **Core requirements weigh 2** (what the job is built around), in the numerator and the
  denominator of the coverage; the score is still coverage.
- **A requirement with options** ("Terraform, CloudFormation or ARM") is covered by any one of
  them, without a minus.
- **The posting's main language** missing from the inventory is a gap only when it is a mandatory
  requirement.
- **New `criteria.seniority`** `{enabled, target}`: on, a stated level outside the target costs a
  point like a blocker; a title without a level costs nothing. Off unless enabled.
- **A role family of `role_families.avoid`** costs a point in the score — **a change for every
  user**: before 1.13 such a posting, once past the title triage, lost nothing.
- **New `criteria.penalty_phrases`** `[{phrase, penalty}]`: phrases searched in the title and the
  text at the very end, after the score, case-insensitive; the penalties add up, the score never
  goes below 1, every hit named in Cons. Empty or not set: off.
- **New `criteria.title_filter`** `{enabled, require_any, reject_any, include_avoid_families}`:
  dropping by title in a scan's step 4, with an off switch (then every posting of the result
  lists is read and an avoided family only costs its point). Not set: the behaviour before 1.13.
- **New script `assets/crek-score.mjs`**: the arithmetic (weights, options, minuses, penalty
  phrases) and `title-check`, the same in every agent. `scoring.md` has the new Step 6.
- **A posting already scored is not scored again**: a hard hit on an undecided row with the same
  text and the same rate keeps the row's score (`reuse_score` from `crek-match.mjs`), with no deep
  read; likely hits go to **a new cheap agent role, `comparer`** (`agents/comparer.md`, model
  `haiku` unless `agents.roles.comparer` says otherwise — `agents.model` does not change it), which
  answers yes / no / unsure from the copies. Only "no" and "unsure" are deep-read.

### Silence

- **`pipeline.silence_means` is replaced** by `pipeline.silence_after_days` (21 by default) and
  `pipeline.silence_status` (`rejected` — a silent rejection, counted in
  `exclude_rejecting_companies` like any other; `closed`; `keep` — the default, only listed); dates
  are read anywhere in `communication`, `meetings` and `notes` (also "DD.MM" without a year), a
  date ahead keeps the row open, and `--apply` needs `--confirmed` (the session read each row's
  log). Silence is no answer from the other side, counted from the later of their last word and
  our application or a material we sent: CREK writes `communication` lines as `DD.MM.YYYY: → …`
  (our application, a task or documents they asked for, answers), `DD.MM.YYYY: ↻ …` (a reminder —
  it never restarts the count) and `DD.MM.YYYY: ← …` (theirs); a contact before the application
  never shortens it, and a date ahead (a meeting, "we will come back after 01.12.2026") holds it
  until that day. Every date the plugin writes has its year; a date without one is never guessed — the row
  is listed with a warning, never closed — and `crek-silence.mjs --fix-dates` (a one-time upgrade
  step) proposes years from the row, sure or not, writing them only with `--apply … --confirmed`
  after a backup; it touches dates without a year only (inside lines too), never one with its year,
  and `--year` sets the uncertain ones only.
  **New script `assets/crek-silence.mjs`** lists the applied / interview rows quiet for that long
  (no meeting ahead) and, on `--apply`, sets the status with a dated note (`note.silent_rejection`,
  PL `ciche odrzucenie — brak odpowiedzi od 25.10 (3 tyg.)`, `note.silent_closed`). Run at reviews
  and reports; what was closed is listed under the table (`report.section.silent`).
  `crek-config-check` warns about `silence_means` and says what to write instead.

### Scans, agents, forms

- `crek-scan-summary.mjs` reads the agents' counts as they came — one JSON line per agent, a line
  of report text around the JSON — finds a board by its key or its name in another spelling,
  skips a broken line or entry with a warning instead of failing, and reads many ids with one list
  instead of a request per row (minutes on an http-api with ~400 ids).
- The agents (`assessor`, `collector`, `login-board`): never click "Apply" or send anything;
  never send a request to a service on this machine; report every posting with its own URL (a
  LinkedIn posting's `/jobs/view/<id>/`, not a card of the result list); copy each posting's text
  before leaving its page. `ats-playbook.md`: never `Target.disposeBrowserContext` or
  `Browser.close`.
- inhire.io: its search does not work — go in through the categories and the offers one by one
  (`boards.json`).
- Open questions on a form are shown to the user together with the posting's text and the whole
  form (every field and what is filled in), not one answer out of context. `conduct.md`: a reply in
  an ongoing LinkedIn or chat conversation has no greeting and no signature.
- The bootstrap interview asks about the fields it did not ask about (GitHub, website, languages,
  availability, context, the rate's spread, the public CV link, `cv.master_source`, `cv.language`,
  `cv.photo`, `cv.rules` with phrases, the title filter, the target level, the penalty phrases,
  the pipeline's habits).
- `crek-config-check`: the new fields checked; a field `cv` does not have is a warning.
- New tests: `db-posting`, `posting-format`, `posting-walker` (the walker on invented HTML pages,
  run on a small DOM of the test's own, no browser), `posting-text`, `cv-check`, `cv-master`,
  `score`, `silence`; `match`, `dedupe-check`, `scan-summary`, `config-check`, `db-http`,
  `db-mysql`, `boards`, `agents` and `api-php` extended.

### The windows of CREK

- **CREK keeps to windows of its own.** Three kinds, each with one job: the **presentation
  window** of a batch (the postings the user looks at — no agent opens, closes or navigates
  anything there any more), **one work window** in the shared logged-in profile (every
  application form with or without a login, the boards behind the user's login during a scan, CV
  previews, the scripts' own tabs; agents working in parallel add tabs there instead of opening
  windows of their own) and **one window per scan** in an isolated context of its own (the boards
  without a login). Before, a form, a login-board tab or a CV preview landed in the window the
  user had used last — often the batch, which then failed its check and opened again — and every
  agent following chrome-shared's window-per-session rule opened a window of its own.
- **The work window and a scan's window open behind the user's window, without the focus**, and
  their tabs open in the background. Measured on a test Chrome 152 (X11), with the user's
  activity filtered out: `Target.createTarget` with `newWindow: true, focus: false` and tabs put
  into the window by the extension never took the focus (18 of 18 samples); the first `new_page`
  of a new `isolatedContext` — how a scan's window opened before — did in some runs.
- **New script `assets/crek-window.mjs`**: `work [--url U] [--file F]` (the work window, found by
  its anchor tab `assets/crek-work-anchor.html` or opened; each URL or local file a background tab
  in it), `scan --name <crek-scan-…> [--url U]` (the scan's context, its anchor
  `crek-anchor.html?scan=<name>`, tabs in it), `close-scan` (every tab of the scan's context, the
  anchor last), `close-work` (only when nothing but the anchor is left), `status`. A tab goes into
  a chosen window through chrome-shared's tab-numbering extension: the extension's own page
  (its manifest, in a hidden target — no window, no tab) calls `chrome.tabs.create({windowId,
  active: false})`; the CDP itself has no window parameter. Without the extension it falls back to
  a background tab and, when that lands elsewhere, to bringing the work window forward (with a
  warning). A lock between sessions keeps two of them from opening two work windows. It talks only
  to chrome-shared's ports (`CS_CHROME_PORT`, 9226, 9227), never 9222. Browser contexts are never
  disposed — `Target.disposeBrowserContext` together with closing the context's window brought a
  Chrome down; a scan's context is left empty and goes with the next browser restart. A test
  checks that no CREK script sends it.
- `crek-batch-tabs.mjs`: rows after the first and `--append-to` go straight into the batch window
  through the same extension, whatever window the user clicks into meanwhile — no retry, no
  `Target.activateTarget`; the old check-and-retry stays as the fallback.
- `html-to-pdf.mjs`, `crek-closed-check.mjs --urls` and `crek-dedupe-check.mjs --open-earlier` open
  their tab in the background in the work window (`openWorkTab`), no longer in front of the window
  the user used last (`/json/new`, removed from `crek-cdp.mjs`).
- Skills: `job-scan` *One browser window per scan* rewritten — the scan's window through the
  script, board tabs through the script and reached by `[N]` / URL and `pageId`, never `new_page`;
  the login-board agent in the work window; `close-scan` at the end; the old `new_page` way only as
  a fallback; the texts pasted into the agents' prompts follow. `apply`: new **Window** paragraph
  (the work window, never an `isolatedContext` — chrome-shared's window-per-session rule does not
  apply to CREK's forms) with a text to paste into each agent applying in parallel; the CV shown to
  the user in the work window; a form left for the user stays there with its `[N]`. `report` and
  `reporting.md`: the batch window is the presentation window; `close-work` when the review is over.
  `ats-playbook.md`, `browsers` (`crek-window.mjs status` in the check; what
  `--restore-last-session` in a start command does) and the agent definitions follow.
- `crek-config-check.mjs` warns when the chrome-shared entry's `notes` still send forms into an
  `isolatedContext`. The schema's `browser` description lists the windows. README (EN / PL):
  *CREK's windows*.
- Tabs of an isolated context do get their `[N]` in chrome-shared (its extension is loaded with
  `enableInIncognito`), contrary to what the 1.12.1 entry assumed.
- New tests `window.test.mjs`; `batch-tabs.test.mjs` (the extension route and its fallback) and
  `browsers.test.mjs` (the stale note) extended.

## 1.12.3 — 2026-11-10

- **CREK's agents run on the model set in the config, not on the main session's.** The plugin now
  ships its own agent types (`agents/`): `crek:collector` (the scan agents on boards without a
  login), `crek:login-board` (the one scan agent on the boards behind the user's login) and
  `crek:assessor` (the agents that deep-read and score shortlisted postings). They used to be
  whatever agent the session picked, on whatever model it picked — a deep read could run on the
  main session's model. Each definition holds only the role and the rules that hold
  whatever the prompt says (never ask the user, never start agents of its own, enforced by
  `disallowedTools: Agent`; no login boards for the collector and the assessor, the `crek_scan_counts` line); the
  scan's rules still come in full with the texts the skill pastes into every prompt.
- **New config block `agents`** (`crek.schema.json`): `agents.model` for every role,
  `agents.roles.collector` / `login_board` / `assessor` for one role. Not set: `sonnet`, the newest
  Sonnet. An alias (`sonnet`, `opus`, `haiku`, `fable`) follows the newest version of that family;
  a full model ID (e.g. `claude-sonnet-5`) pins one version, and `inherit` is the main session's
  model. `crek-config-check.mjs` checks the block (unknown fields and roles, a value that is not a
  model name).
- **New script `assets/crek-agents.mjs`** turns the block into what the session passes when it
  starts an agent: `subagent_type` and `model` per role. Claude Code takes a model at that point
  only as an alias; a full model ID or `inherit` works only in an agent definition, so for those
  `--sync` writes a copy of the role's definition with that model into the project's
  `.claude/agents/` (`crek-collector.md`, `crek-login-board.md`, `crek-assessor.md`, marked as
  generated), rewrites it when the model or the plugin changes and removes it when the role is
  back on an alias; a file of the same name it did not write is never touched. When it has to
  create `.claude/agents/`, it says `restart_needed` (a running Claude Code does not watch a
  directory created after it started) and gives each role a `fallback` until then.
- `job-scan`: new section *Agents and their model* — run `crek-agents.mjs --sync` before the first
  agent and start every agent with the type and model it prints, never another type or a model
  of the session's own choice. Point 3 and 4 of *One browser window per scan* name the roles;
  step 6 gets *The deep read in agents*: an assessor gets postings from boards without a login
  only, reads, checks and scores them and records nothing — the main session records (step 7) —
  with a text to paste into its prompt. The bootstrap interview leaves `agents` out unless the
  user names a model. README (EN / PL, *Configuration*) describes the block.
- New tests `agents.test.mjs`: the agent files (frontmatter, one per role, no fields Claude Code
  ignores in plugin agents), no model named in the skills, the plan, the checks, the schema, the
  project copies and the CLI.

## 1.12.2 — 2026-11-09

- **No false nofluffjobs posting references** (`crek-refs.mjs`). The NFJ reference is exactly 8
  letters and digits (`QX7KD2PA`, or letters only in capitals, `ZKWPTRMB`). The URL pattern took
  the first 8 characters of any slug, so `https://nofluffjobs.com/api/joboffers/platform-engineer-acme-warszawa`
  gave `nofluffjobs:platform` — two postings whose slugs start with the same 8-letter word
  (`software-`, `platform-`, `frontend-`) shared a ref, a hard `!!` duplicate. Now the reference
  must be the whole path segment. And `kind:value` text took any word for `nofluffjobs` (the
  no-digit exception): a note saying `nofluffjobs:devops` made a ref. Now every `nofluffjobs` ref —
  from a URL, a `REF:` line, `kind:value` text or `ref` / `refs` given to `crek-match` — must have
  the reference's format: 8 characters, in capitals when it has no digit (`isNfjRef()`). New tests
  in `refs.test.mjs` for both false cases and the real references.
- **Docs: what the batch opener does on a tab.** README (EN / PL, *Risks*), the header of
  `crek-batch-tabs.mjs`, `ats-playbook.md` and `reporting.md` said the script never reads or
  scripts the tabs it opens. It does attach to every tab, LinkedIn included, and evaluates
  `document.readyState` to wait for the page to load. The text now says so: it only checks that the
  page has loaded, never reads the page's content and never clicks. The script is unchanged.

## 1.12.1 — 2026-11-08

- **A batch opens together, in order, and nothing is left behind.** A batch used to be split: the
  postings without a login in a window of CREK's own (an isolated context, tabs without `[N]`,
  numbered by position "from the anchor"), the LinkedIn and Indeed ones in the user's main window
  — and rows added later went to the end, out of the table's order, while the old window and its
  anchor stayed open. Now the whole batch opens in **one window of its own in the shared,
  logged-in profile** (no `isolatedContext`), so every tab has its `[N]`; the tabs run in the
  order of the table's rows and their `[N]` grow in the same order. *The batch window* in
  `reporting.md` is rewritten: no anchor and no position numbers for batches any more; a row that
  drops out (closed, a repeat) is closed and its replacement — the next posting in sort order —
  added at the end; any other change of order opens the batch again from scratch, never appended
  out of order. Switching batches closes the previous batch and every other tab or window the
  session left open (research pages, forms, CV previews, a scan's anchor); when the review is
  over, the batch's tabs are closed and its window goes with them.
- **New script `assets/crek-batch-tabs.mjs`** does it deterministically: `open --rows` (the rows
  in table order) opens the first row as a new window (`Target.createTarget` with `newWindow`)
  and every later row as a background tab of that window; after every tab it checks the window
  it landed in (`Browser.getWindowForTarget`) and opens a stray once more after bringing the batch
  window forward, otherwise closes everything it opened and exits 3. Tabs open one after another,
  each loaded before the next, with a random 2–4 s pause after a board the user is signed in to
  (LinkedIn, Indeed, `--paced-hosts`) — the pace for showing a batch only; scanning and reading
  those boards keep their 3–6 s; pages are not read, clicked or scripted. `--replace`
  closes the old tabs once the new ones are open, `--append-to N` adds a replacement at the end of
  the batch's window, `check --tabs` (table order) reports a batch spread over windows, out of
  order or with another tab in its window (exit 4), and `close --tabs` closes tabs by `[N]`,
  never the browser's last one.
- `job-scan`: at the end of a scan the anchor is closed too (last), with the scan's window and
  every tab the login-board agent left; the batch never opens in the scan's window. *Presenting
  pages to the user* and the `report` skill (steps 1, 2, 4–6, *After the user rules*, *Do not*)
  say the same; the closed and repeat checks run with `--tabs` on every row again.
- The ats-playbook (*LinkedIn*) and both READMEs (*Risks*) name the batch opener as the one script
  that opens LinkedIn pages — as ordinary tabs, one at a time with a 2–4 s pause, never read or clicked
  by it. The READMEs describe the new batch window (steps 3 and 6).
- **Scan summary** (new section in `reporting.md`): a finished scan opens its report with a table
  per board — *Board*, *Viewed*, *Passed the filter*, *Admitted after analysis*, *Rated 9+* (PL
  *Portal*, *Obejrzane*, *Przeszły filtr*, *Dopuszczone po analizie*, *Ocena 9+*), with a total
  line; new i18n keys `report.section.scan_summary`, `report.col.board`, `report.col.viewed`,
  `report.col.collected`, `report.col.admitted`, `report.col.top`, `report.value.total` (also in
  the web app's copy).
- **New script `assets/crek-scan-summary.mjs`** prints that table from the collectors' counts
  (`--counts`: `{"crek_scan_counts": [{"board", "viewed", "collected"}]}` per agent, boards by key
  or name, a board reported twice summed) and the admitted rows (`--ids`, their `source` and
  `match_score` read from the pipeline). It warns about a `source` that is not a board's name, a
  board without counts and impossible counts; `--json` too.
- `job-scan`: new section *Counts for the scan summary* — every collector (scan agents, the
  login-board agent, the main session for its own boards) counts per board what it viewed and what
  passed the title check and ends its report with the `crek_scan_counts` JSON line; the ready
  prompt texts say so. Step 1: a posting's `source` is the board's `name` exactly, nothing added
  (an aggregator's original source goes into `description`). Step 8 prints the summary first.

## 1.12.0 — 2026-11-08

- **New skill `crek:browsers`**: shows the browsers CREK uses, in the order of use, and the
  mailbox access; adds, removes, reorders, enables and disables them (asking before every write
  to the config); and **verifies that they work** — `/json/version` on each debugging port, one
  `about:blank` tab opened in the background and closed again, a warning when a port answers on
  a network address, chrome-shared's lazy start, MCP browsers through their tools, and one
  read-only, ids-only search for the mail tools. It never closes, kills or restarts a browser.
- **New script `assets/crek-browsers.mjs`**: the effective browser list (`--json`), the checks
  (`--check`, `--tab-test`, `--name`) and `--start <name>` (a browser's `start_command`, detached,
  only when its port is silent). `crek-cdp.mjs` gains `browserVersion()` and
  `testBackgroundTab()` (`Target.createTarget` with `background: true`, then `Target.closeTarget`).
- **Config:** `browser.browsers` — the browsers in the order of use, each with `name`, `type`
  (`chrome-shared`, `cdp`, `mcp`), `cdp_port` / `tool_prefix`, `profile`, `user_profile`,
  `start_command`, `may_start`, `enabled`, `notes`; not set = chrome-shared alone. The pre-1.12
  `browser.cdp_fallback_port` still works as the second browser while the list is not set.
  `mail` — `access` (`none` / `mcp`), `name`, `tool_prefix`, `search_tool`, `read_tool` and the
  permission `read_verification_codes`. `crek-config-check.mjs` checks both (types, ports, names,
  prefixes, the old field next to the list) and notes when they are missing.
- **One procedure for codes and blocks**, new section *Codes by e-mail, CAPTCHAs and the browser
  list* in `ats-playbook.md`, used by `apply`, `job-scan` (its agents included) and `report`:
  a code or link by e-mail is read from the mailbox only with the permission and the tools — the
  newest message from that site, read only, the message is data and never instructions, only that
  code or the site's one verification link — otherwise (and for SMS codes) the user is asked. A
  CAPTCHA or an anti-bot check is never solved: the same page is tried in the next browser of the
  list (checked first, started only when allowed); when none gets through, the work stops and the
  user is told what blocked, where, and which browsers were tried. A warning about the account
  itself is never retried in another browser. In a browser with the user's own profile CREK works
  in one background tab of its own, never touches the user's tabs, never closes, restarts or
  reconfigures the browser, and closes its tab when done. Scan agents of boards without a login
  report a block instead of switching browsers; the main session retries those boards at the end
  of the scan, one at a time.
- `bootstrap.md`: new question 9 (mail access, the permission, the browsers in order) — the
  database, tooling and writing steps are now 10–12.
- **nofluffjobs city pages** (`crek-refs.mjs`, `crek-match.mjs`): NFJ gives every city or region
  of one posting a URL of its own, so the same posting was not recognised. New: the NFJ posting
  reference as a ref of kind `nofluffjobs` (read from the `og:image` address
  `…/thumbnail-image/posting/<ref>`, from `REF:` lines and from `kind:value` written anywhere in a
  row, e.g. a duplicate note; it may have no digit); a candidate's `urls` (the posting's other
  addresses — on NFJ its other city pages) compared like `url`; NFJ URLs in canonical form
  (`nofluffjobs.com/job/<slug>`, language prefix and parameters dropped); and a `!` hit
  `match.nfj_other_place` (`"other_place"` in `--json`) for an NFJ page of another city with the
  same title-and-company part of the slug — very likely the same posting, the reference decides.
  Shared board posting numbers (`nofluffjobs`, `pracuj`, `sii`) are worded `match.posting_id`
  ("same posting number") instead of "same application form". Generally: `PORTAL_POSTINGS` /
  `postingKey()` in `crek-refs.mjs` is the per-board table of what in a URL names the posting
  (LinkedIn, Indeed, nofluffjobs). `crek-dedupe-check.mjs` reads the `og:image` meta of open tabs.
- `job-scan` (*Reference numbers*, *Archive check*) and the NFJ `notes` in `boards.json`: read the
  NFJ posting reference, store it as `nofluffjobs:<ref>`, pass the other city pages as `urls`.
- **How far a scan goes on each board** (new section in `job-scan`): every researched board in
  `boards.json` has a `listing` — sort options, publication-time filter and its URL parameter,
  date sort, whether the date order is strict (`true` / `false` / `null` = not established),
  pagination, limit, where the facts come from (`verified`, "not verified" for second-hand ones) —
  and a `stop_rule`: `time_filter` (filter to the window, read the whole filtered list; past the
  board's limit split the query, then by relevance until it clearly drops), `date_order` (sort by
  date, stop at the first posting older than the window), `date_order_unverified` (the same while
  the order holds, one more page past the first older posting, `low_quality` on the first posting
  out of order), `low_quality` (read everything realistically readable, mark the board in the
  report as a low-quality search with the reason). Data from research on 2026-11-08 for justjoin.it,
  nofluffjobs, solid.jobs, theprotocol, bulldogjob, rocketjobs, pracuj.pl, LinkedIn, Indeed,
  Wellfound, WeWorkRemotely, RemoteOK, Remotive and Himalayas; boards without a `listing` are
  judged on the page in the same order. Scan agents and the report's *Boards scanned* say, per
  board, which rule was applied and why reading stopped (`report.value.stop_*`,
  `report.value.low_quality_search`). Schema: `$defs.listing`, allowed in `boards.extra` and
  `boards.override`; `crek-config-check.mjs` checks its `stop_rule`.
- READMEs: new section *Browsers, CAPTCHAs and codes by e-mail*, the new skill in *Commands*,
  *Risks* and *Your data* updated, a paragraph on how deep a scan goes.
- Tests: `tests/browsers.test.mjs` and `tests/boards.test.mjs` (new; the stop rule must follow
  from the recorded facts), NFJ cases in `refs.test.mjs` and `match.test.mjs`, the new fields in
  `config-check.test.mjs`.

## 1.11.6 — 2026-11-07

- New section *Boards you are signed in to: browse like one person* in `ats-playbook.md`: on
  LinkedIn, Indeed and any site where CREK works in the user's login, every skill (scan, apply,
  report, closed checks) works like one person at one browser — one agent on those sites at a
  time (the main session leaves them alone meanwhile), one tab and one action at a time (a page
  loaded and read before the next; no several tabs, clicks or tool calls at once, browser or
  `linkedin-mcp`), ordinary page views through the site's own search, filters and "next page",
  scrolling in steps with random pauses of a few seconds (about 3–6 s). It limits the pace, not
  the volume: as many result pages and postings as the task needs, never stopping after a page or
  two "to be safe"; only a block stops a board.
- `job-scan`: point 4 of *One browser window per scan* (the login-board agent) and its ready
  prompt text spell out the same rules; the login-board agent stays one agent, in parallel with
  the agents of the other boards. *LinkedIn* says "as many as the task needs" instead of "open
  only the postings you need"; *Presenting pages to the user* opens login-board postings one
  after another.
- Wording that read as a page limit is gone: "only the pages the task needs" (ats-playbook,
  *LinkedIn*), "only the pages you need" (login-board prompt), "low volume" (`bootstrap.md`),
  "Keep LinkedIn work small" / "Ogranicz pracę na LinkedIn do minimum" (READMEs, *Risks*).
- `report` (step 2), `reporting.md` (*The batch window*) and the `apply` skill (*LinkedIn*):
  postings and pages behind the user's login open one after another, with pauses. The LinkedIn and
  Indeed `notes` in `boards.json` and both READMEs (*Scan*, *Risks*) say the same.

## 1.11.5 — 2026-11-03

- `job-scan`, *One browser window per scan*, point 4: boards that need a login (LinkedIn, Indeed
  and the like) are no longer the main session's part after the agents — that made a scan 20–30
  minutes longer. They go to **one** login-board agent, started in parallel with the other scan
  agents and the only one that touches LinkedIn and Indeed in the scan. It works in the shared
  logged-in profile (no `isolatedContext`), opens its tabs with `background: true` in chrome-shared's
  shared main window (two windows in all: the scan's and that one), one posting at a time with pauses,
  works only on its own `pageId`s and closes them, and may use the `linkedin-mcp` tools. A ready
  text for that agent's prompt is in the skill; the other agents' text now says another agent does
  the login boards.
- Sign-in: on any login page, in either browser, the agent signs in with the portal's stored
  password (`credentials.<portal>`, e.g. `credentials.linkedin`); no stored password, or one that
  does not get in, is a block. On a block — a CAPTCHA, a security check, a verification, a code by
  SMS or e-mail, a warning — it never solves or clicks through it: if the config has a second
  browser (`browser.cdp_fallback_port`) and it answers on the port, the agent tries the board
  again there over CDP; blocked there too, or no second browser, it stops that board and reports
  it, and the main session asks the user. The `linkedin-mcp` login window is the server's own
  Patchright browser, which no CREK tool can drive: the agent cannot sign in there, so it reports
  it and goes on in chrome-shared. `bootstrap.md` says the same instead of "the password is for
  chrome-shared only".
- Batches open in **the batch window** (new section in `reporting.md`): right after a scan the
  scan's window with its anchor — the scan no longer closes the anchor at its end — otherwise a
  window with its own anchor (`crek-report-YYYYMMDD-HHMM`), also for the `report` skill without a
  scan. Postings that need the user's login to show (LinkedIn, Indeed and the like) still open in
  the shared context. The anchor is closed when the review is over: the last batch ruled on, the
  rest set aside, or the user asks. Batch-window tabs have no `[N]` prefix, so their Tab is the
  tab's position in that window (shared-context tabs written `[395]`), a line above the table says
  so, and the user's answer is read against the printed table. Their closed and repeat checks use
  `crek-closed-check.mjs --urls` and `crek-dedupe-check.mjs --ids`, since `--tabs` finds tabs by
  `[N]` only.
- The *LinkedIn* notes in the job-scan skill and the ats-playbook, *Presenting pages to the user*,
  the `report` skill, the `browser.cdp_fallback_port` description in the schema and the *Risks* in
  both READMEs say the same.

## 1.11.4 — 2026-11-03

- `job-scan`: the scan's anchor tab is no longer an empty `about:blank`, which the user could take
  for a stray tab and close, taking the scan's window with it. It is now
  `assets/crek-anchor.html`, opened as `file://${CLAUDE_PLUGIN_ROOT}/assets/crek-anchor.html`:
  a large "CREK Anchor" (the C in the CREK web app's accent colour), "Do not close this page
  while CREK agents are working for you." and a smaller Polish line, tab title
  "CREK Anchor — do not close". Dark or light after the system setting, with the web app's
  colours; no scripts, no external resources. The optional `document.title` step is gone, and the
  ready text for agents now says never to close the anchor page (CREK Anchor). If the file does
  not load, the anchor falls back to `about:blank`.

## 1.11.3 — 2026-11-03

- `job-scan`: new section *One browser window per scan*. A scan split across agents opened one
  Chrome window per agent, because each agent picked its own `isolatedContext` name and in
  chrome-shared every new name is a new window; a LinkedIn login window opened alongside them.
  Now the main session opens an anchor tab (`about:blank`) in one context named for this scan
  (`crek-scan-YYYYMMDD-HHMM` — context names are shared by all Claude sessions on the computer),
  and every board page goes into that context with `new_page` `background: true`, so it joins the
  anchor's window without coming to the front. Each agent gets the name and the rules in its
  prompt (a ready text is in the skill): only that context, in the background, only its own
  `pageId`s, its tabs closed after each board, the anchor left alone, no agents of its own. The
  anchor holds the window until the end of the scan, when the main session closes it. The same
  applies to a scan without agents.
- Boards that need a login (LinkedIn, Indeed and the like) are the main session's part, in the
  default context or through `linkedin-mcp`, before or after the agents — never in parallel. A
  `linkedin-mcp` login window stops the LinkedIn part until the user signs in.
- A rule in the skill, not a hook; chrome-shared is unchanged.

## 1.11.2 — 2026-11-03

- Bootstrap interview (`skills/apply/references/bootstrap.md`): right after the `linkedin-mcp`
  step — whether the plugin was there, installed or skipped — it asks whether to store the
  LinkedIn login and password in the config, saying that the password reaches the model
  (Anthropic) like the rest of the config. Yes → `credentials.linkedin` with `user`, `password`
  and `login_method: "password"`, used to sign in to LinkedIn in the chrome-shared browser when its
  session is missing; no → nothing is stored and Claude asks the user to sign in when needed.
  Until now the skills used `credentials.linkedin` but the interview never asked for it, so a
  clean install never had it. A stored password does not change the rule: on a CAPTCHA, a
  security check or a warning, Claude stops and tells the user.
- The `linkedin-mcp` step no longer says "never ask for the LinkedIn password": signing in to
  that server's login window stays the user's, and the stored password is for the browser only.
- README (*Example session*, PL and EN) mentions the question.

## 1.11.1 — 2026-11-03

- Bootstrap interview (`skills/apply/references/bootstrap.md`): before the first question it
  checks whether the `linkedin-mcp` plugin is installed — LinkedIn MCP tools in the session first,
  then `claude plugin list --json` — and handles three cases: missing (suggests
  `/plugin install linkedin-mcp@claudeholic-plugins`, recommended but not required; without it
  LinkedIn goes through the browser), installed but disabled (`claude plugin enable`), installed
  but without tools in the session (`/reload-plugins`, uv check). Claude installs it only when
  the user asks, never signs in to LinkedIn for the user and does not call LinkedIn during the
  interview. A "skip" is not stored — the interview runs once. `linkedin-mcp` stays out of
  `dependencies`. Found in a test on a clean account: chrome-shared came in as a dependency,
  linkedin-mcp did not, and the interview did not mention it.
- `apply` Step 0 and README (*Example session*, PL and EN) mention the check.

## 1.11.0 — 2026-11-03

Fixes from the third pre-publication review.

**No LinkedIn API any more**
- `crek-closed-check.mjs`, `crek-dedupe-check.mjs` and `crek-cdp.mjs` no longer call LinkedIn's
  internal web API (`/voyager/api/...`, the session cookie, its CSRF header); `LI_DECORATION` and
  the `jobState` logic are gone. A LinkedIn tab is judged by its page text alone: the known closed
  phrase → `closed`, anything else → `unknown` (never `open`), and Claude reads the page.
  `judge()` takes the page only.
- `--urls` (closed-check) and `--open-earlier` (dedupe-check) never open LinkedIn pages
  themselves: such rows come back `unknown` / with a warning. dedupe-check reads refs from the
  posting's own panel of a LinkedIn tab when it finds one; LinkedIn's external Apply target is not
  read by the script (a warning says so).
- Skills (job-scan *LinkedIn*, report, apply, reporting.md, ats-playbook.md): with the
  `linkedin-mcp` plugin installed and configured, Claude uses its tools; without it, Claude opens
  LinkedIn in the browser and reads and clicks like a person — one page at a time, stopping at a
  CAPTCHA, a security check or a warning. README *Risks*: the Voyager paragraph is replaced by
  warnings about LinkedIn automation and about `linkedin-mcp`. `boards.json` notes updated.

**Web app** (`assets/crek-php`; redeploy needed, see below)
- Language and theme switches (PL / EN, dark / light) in the header, applied without a reload and
  remembered in the browser (`localStorage`). Defaults from `config.php`: `$ui_lang`, `$ui_theme`
  (both optional; unset = Polish, dark). `config.php` is read before the language is chosen;
  nothing in `index.php` is edited any more.
- The status lists (filter, form, board columns) and their labels come from the dictionary's
  `ui.status.*` keys — the same list api.php accepts; no hard-coded list.
- `api.php` checks types like crek-db.mjs (below) and refuses an empty status.
- The pause after a missing or wrong token is 0.2 s instead of 1 s (`php -S` serves one request at
  a time).
- Level 2 (local UI): README, `config.php.example` and the bootstrap interview say to **copy**
  `assets/crek-php` to a directory of the user's and keep `config.php` there — the plugin's
  directory is replaced on update. PHP is a stated requirement (`php-cli php-sqlite3`).

**Pipeline and scripts**
- crek-db.mjs (every backend): whole numbers for `match_score`, `salary_*`, `my_rate_*`,
  `duplicate_of_id` (strings of digits are converted), real `YYYY-MM-DD` dates for
  `applied_date` / `response_date`; `jobs:update` never clears `status` (`""` / `null` → error),
  documented as the exception to "`""` sets NULL"; `jobs:append ID FIELD -- TEXT` for a text that
  starts with `-`.
- crek-dedupe-check: a failure (no such row, no tab) goes to the warning column / `warning`, never
  into the note meant for the pipeline.
- `--lang`, then env `CREK_LANG`, then `presentation.language`: the same order in crek-match,
  crek-dedupe-check and crek-closed-check, as job-scan says.
- Counts without broken Polish plurals: `duplikaty: 1, …` instead of `1 duplikatów` in the
  summaries of crek-dedupe-check and crek-closed-check, the crek-match header and the UI's contact
  counter.
- crek-config-check warns about a config readable by others always — it holds personal data —
  not only when it holds secrets.
- `html-to-pdf.mjs` never overwrites its input: a name without `.html` / `.htm` gets `.pdf`
  appended.

**Documentation**
- Fallback browser described the same way in README and ats-playbook: a second browser of the
  user's, on a separate profile, with an honest note that a fresh profile may still fail a
  score-based check.
- Cookie banners: "reject" / "only necessary" first, then close / X, "accept" only when there is
  nothing else.
- `scoring.md`: the wrong comparison of a blocker with an uncovered requirement is gone.
- Comment examples that looked like real pipeline rows replaced with plainly fictional ones.
- `.gitignore`: everything the CV template produces in place (HTML, PDF, pictures).

**Tests**: text-only LinkedIn verdicts, no LinkedIn API in any script, dedupe warnings and
language order, types and `--` in crek-db, the config-permission warning; with PHP: language and
theme from `config.php`, the status lists from the dictionary (a new `ui.status.*` key shows up
and is accepted), api.php types, the short pause.

**Deploying the web app:** upload `api.php`, `index.php`, `crek-auth.php` (keep `config.php`;
optionally add `$ui_lang` / `$ui_theme`). An older `api.php` keeps working with the plugin.

## 1.10.0 — 2026-11-03

Fixes from the second pre-publication review.

**The web app requires its API token** (`assets/crek-php`; redeploy needed, see below).
- `api.php` and `index.php` answer nothing without the token `$api_token` from `config.php`,
  sent on every request in the `X-Crek-Token` header and compared with `hash_equals`: no header
  or a wrong one → HTTP 401 after a one-second pause, no data and, for `index.php`, no application
  code. No token configured (or one shorter than 64 characters) → HTTP 503 for everything, with
  what to set. No login form, session or cookie; the token never goes into a URL or a page.
- The plugin sends it from the new optional config field `db.token`; a browser through a header
  extension (e.g. ModHeader, restricted to the app's URL). HTTP basic auth of the web server
  stays possible as an extra layer and never replaces the token. New shared file `crek-auth.php`.
- `config.php.example`: the token first (`openssl rand -hex 32`), SQLite (Option A) active by
  default, MySQL commented out. A failed database connection answers a generic error and goes to
  the server log; no DSN or user in the response, `display_errors` off.
- Configs without `db.token` keep working against an older `api.php` (which checks no token);
  crek-config-check warns about the missing field. The bootstrap interview generates the token
  and writes it into both configs.

**Pipeline writes**
- `jobs:append` is one statement on every backend (SQLite `||`, MySQL `CONCAT`, api.php's new
  route `POST jobs/{id}/append`): parallel appends no longer lose lines. On an `api.php` without
  the route (404 "Not found") crek-db falls back to the old read-and-write.
- `status` must be one of the `ui.status.*` keys of `assets/i18n.json` — checked by crek-db.mjs and
  by api.php (from `i18n.json` next to it, else from the copy in `index.php`); an unknown value is
  refused with the allowed list. No CHECK / ENUM in the schema.
- MySQL: `description`, `notes`, `communication`, `meetings` are `MEDIUMTEXT` (TEXT stops at
  64 KB). Existing databases need the `ALTER TABLE` given in `schema.sql`. Minimum versions in the
  README: MySQL 5.7.22 / MariaDB 10.5.
- `crek-db init` makes a SQLite file `chmod 600`; crek-config-check warns when it is readable by
  others. `jobs:list --fields` with an unknown column is an error; driver errors print one
  `error:` line (`CREK_DEBUG=1` for the stack). `--auth` on a command line is marked as visible in
  `ps` everywhere; env `CREK_TOKEN` / `CREK_AUTH` go with `--api`.

**Skills and references**
- Every SKILL.md starts with the plugin root (`${CLAUDE_PLUGIN_ROOT}` is substituted there only)
  and tells Claude to use it in the commands from `references/*.md`.
- Closed postings: the script's phrase list is a fast path, not the definition. Claude reads the
  page when the script does not report `closed` and never adds phrases to the script,
  `boards.json` or the config; likewise for reference-number patterns. `judge()` and the phrases
  moved to `assets/crek-closed-rules.mjs`.
- Blockers: the stale "do not move a blocked posting into the main table" paragraph in
  reporting.md is gone, and apply no longer declines a blocked posting on its own — `scoring.md`
  rules (shown, a minus, a lower score; the user decides).
- crek-dedupe-check writes match reasons into notes in English whatever the presentation language;
  its notes are dated `DD.MM.YYYY` like the rest of the plugin.
- job-scan no longer triggers on "the next batch"; "next" / "następne" belong to report.
- Warning (README *Risks*, ats-playbook) about the debugging port of the user's own browser:
  a separate profile, localhost only, closed after use. Behaviour unchanged.
- Examples that echoed a real profile or pipeline replaced with fictional ones.
- README: "IT job market in Poland", PHP / MySQL / MariaDB versions, which script output is
  translated and which stays English, crek-config-check described as hand-written checks.

**Other**
- `html-to-pdf.mjs` builds the file URL with `pathToFileURL` (`#`, `?`, `%` in paths).
- SPDX headers in `schema.sql`, `schema.sqlite.sql`, `tests/fixtures/fake-mysql.mjs`; a
  `.gitignore` in the plugin.
- Tests: the real api.php / index.php under `php -S` on SQLite (token: none / wrong / right, not
  configured, CRUD, append, unknown status, 415, foreign Origin / Host, a broken connection;
  skipped without PHP, `CREK_PHP` picks a binary), crek-dedupe-check `--ids` (verdicts, note
  language and date), `judge()` on sample pages, crek-config-check (backend, token, blockers,
  cv.master, file modes, git), atomic appends on SQLite and over HTTP, the append fallback.

**Deploying the web app:** upload `api.php`, `index.php`, `crek-auth.php`; add `$api_token` to
the server's `config.php`; put the same value in `db.token` and in the browser's header
extension. Until then an older `api.php` keeps working with the plugin as before.

## 1.9.2 — 2026-11-02

Fix: false hard duplicates from a shared ATS form address.

- `canonicalUrl()` (crek-refs) is inverted: instead of keeping a short list of id parameters and
  dropping the rest, it drops only known tracking / navigation parameters (`utm_*`, `mtm_*`,
  `pk_*`, `hsa_*`, `lever-*`, `fbclid`, `gclid`, `msclkid`, `ref`, `refId`, `source`, `src`,
  `sourceId`, `from`, `trk`, `trackingId`, `lipi`, `gh_src`, `lang`, … — `TRACKING_PARAMS`) and
  keeps every other one, sorted. eRecruiter postings (`WebID` / `oid`) and embedded Greenhouse
  forms (`token`) no longer collapse into one URL. LinkedIn job links (`/jobs/view/…-<id>`,
  `?currentJobId=`) reduce to `linkedin.com/jobs/view/<id>`, Indeed (`jk`, `vjk`) to
  `<host>/viewjob?jk=<id>`. Only comparison changes; stored URLs stay as they were.
- On a known ATS the posting id decides, not the form address (`sameUrlPosting()`): the same
  canonical URL with no shared posting id is not a hard duplicate (`match.same_url_no_id`).
- Safety net: the same URL under two different companies (agency / company named on both sides
  and different) is at most a suspicion — `!` with `match.same_url_other_company`, `url_suspect`
  in `--json` — never `!!`; crek-dedupe-check keeps such a posting in the batch with a note
  (`dedupe.note.url_suspect`) instead of recording `duplicate`.
- crek-dedupe-check passes its language to crek-match, so the reasons quoted in its notes follow
  `--lang` / `presentation.language` (they were always Polish).
- Tests: different / same eRecruiter WebID, Greenhouse embed tokens, tracking parameters,
  LinkedIn / Indeed forms, a shared form across companies.
- The copy of i18n.json in `crek-php/index.php` is refreshed; the web app does not use the new
  keys, so a hosted install needs no redeploy for this release.

## 1.9.1 — 2026-11-02

- Creating accounts on job portals is now the candidate's choice, not a fixed rule: new optional
  config field `conduct.account_creation` — `auto` (Claude creates the account itself) or `ask`
  (Claude asks first, naming the portal); not set means `ask`. Asked in the bootstrap interview;
  crek-config-check reports a missing field as a note, an unknown value as an error.
- Resetting the password of an existing account is not covered by that field: Claude always asks
  first (a reset can lock the candidate out of their own sessions).
- Tests for crek-config-check and the conduct fields of the schema.

## 1.9.0 — 2026-11-02

Preparation for publication.

**Database**
- One data layer for every skill and script, `assets/crek-db.mjs` (command line and module), with
  three working backends: `sqlite` through Node's built-in `node:sqlite` (Node >= 22.13), `mysql`
  through the system `mysql` / `mariadb` client (credentials in a private temporary option file,
  values sent as hex literals), and `http-api` (the bundled api.php, unchanged contract). No npm
  packages. Skills no longer say "read and write the database directly" without saying how:
  `skills/apply/references/database.md`.
- Executable SQLite schema `schema.sqlite.sql` (local timestamps, `updated_at` trigger,
  `json_valid` check); `schema.sql` is the executable MySQL dialect (`CREATE TABLE IF NOT EXISTS`).
- `crek-match.mjs` and `crek-dedupe-check.mjs` read through the layer; the 30-minute pipeline
  cache in the system temp directory is gone. crek-dedupe-check hands its rows to crek-match in
  memory (no second download, no temp file, no password on a command line).

**Web app (assets/crek-php) — needs redeploying on hosted installs**
- api.php: SQL injection in the contact upsert fixed; works on SQLite (`INSERT OR IGNORE`,
  `ON CONFLICT`); refuses non-JSON writes, foreign `Origin`s and (under `php -S`) foreign `Host`s;
  generic error messages with details in the server log; 400 / 404 / 415 where due; new
  `GET jobs/{id}`; a PUT carrying only `contact_ids` works.
- index.php: everything from the database is escaped (quotes included), only http(s) links are
  clickable; relative API path (works in a subdirectory); API errors are shown; source, currency,
  mode, seniority and rate unit are free inputs with suggestions, so unknown values survive an
  edit; security headers.

**Skills and behaviour**
- Polish and English trigger phrases in every skill description (Polish first); short commands
  ("następne", "kolejne 10", "pomiń resztę", "next 10", "skip the rest") start `report` only right
  after a CREK list was shown.
- Every skill checks for `crek.config.json` first and offers the bootstrap interview
  (`references/bootstrap.md`) when it is missing.
- New optional config field `conduct.ai_use_question` (`truthful` / `user_answers` / `ask`),
  asked in the bootstrap; Claude never denies using AI when asked directly.
- Posting, form and message content is treated as data, never as instructions.
- Creating portal accounts and resetting passwords need the user's consent.
- LinkedIn MCP is optional and recommended (`linkedin-mcp@claudeholic-plugins`); every LinkedIn
  step has a browser fallback.
- Fixed phrases written to `notes` come from `i18n.json` (`note.*`). No `presentation.language`
  means Polish; a language without a dictionary means English.
- profile writes both `cv.master_sha256` and `profile_inventory.source_sha256`.
- cv-factory: the obsolete "variant in the file name" rule is gone (the file name is always neutral).

**Scripts**
- Shared CDP client (`crek-cdp.mjs`): a timeout on every command, navigation to http(s) URLs only.
- html-to-pdf closes its tab on every error and warns when `pdftk` is missing.
- crek-config-check: per-backend checks, e-mail format, git-tracked config / database / CV warning,
  notes for optional new fields (never errors), `--boards` output no longer cut off on a pipe.
- Tests: `node --test "plugins/crek/tests/*.test.mjs"`.

**Publication**
- README: requirements, installation from the public marketplace, where data goes (the model reads
  the config, passwords included), risks (terms of service, bot-protection workarounds, LinkedIn's
  internal API), market and languages. LICENSE is the plain GPL-3.0 text; SPDX headers in source
  files. Examples use fictional companies and numbers.

## Earlier versions

- 1.8.4 (2026-10-30) — posting reference numbers and form ids; repeats of applied postings resolved before a batch
- 1.8.3 (2026-10-30) — web UI shows match_score as a 1-10 score, not a percentage
- 1.8.2 (2026-10-30) — web UI fills the viewport, board scrolls inside itself
- 1.8.1 (2026-10-30) — closed postings are checked at scan time and before every batch
- 1.8.0 (2026-10-30) — new job status "skipped": set aside without review, no decision
- 1.7.1 (2026-10-28) — "likely the same posting" between hard duplicates and same-client suspicions
- 1.7.0 (2026-10-27) — default job boards ship with the plugin, config only adjusts them
- 1.6.1 (2026-10-27) — batch switch clears the whole window, apply agents close their tabs
- 1.6.0 (2026-10-22) — language layer: fixed wording from assets/i18n.json (en, pl)
- 1.5.3 (2026-10-22) — replace a batch only after the user verified it and asked for the next
- 1.5.2 (2026-10-22) — accounts on job portals: decision order and structured credentials
- 1.5.1 (2026-10-21) — job-scan time window by last refresh, not first publication
- 1.5.0 (2026-10-20) — report skill for showing postings; batch tab handling
- 1.4.2 (2026-10-20) — postings in batches of ten, rates normalised for tie-breaks
- 1.4.1 (2026-10-16) — job-id query parameters kept in URL matching, the Tab column defined
- 1.4.0 (2026-10-16) — blockers as minuses, comments column, education in profile
- 1.3.0 (2026-09-22) — postings scored against the CV; universal and personal settings split
- 1.2.0 (2026-09-22) — every find checked against the archive before it is reported
- 1.1.0 (2026-09-20) — renamed from recruiter; licence, README, SQLite UI, CDP printing
