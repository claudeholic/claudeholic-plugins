# The pipeline database — how to read and write it

Every read and every write goes through one script, whatever holds the pipeline:

```bash
node "${CLAUDE_PLUGIN_ROOT}/assets/crek-db.mjs" --config crek.config.json <command> [args]
```

`db.backend` in `crek.config.json` picks the implementation; the commands, the JSON they take and
the rows they return are the same for all three:

| Backend | `db.path_or_url` | What the script uses | Needs |
|---|---|---|---|
| `sqlite` (default) | a file, relative to the config: `crek.db` | Node's built-in `node:sqlite` | Node >= 22.13 |
| `mysql` | `mysql://user@host:3306/database` (`?ssl=required`, `?socket=/path` optional); password in `db.auth` as `user:password` | the system client `mariadb` / `mysql` (or `db.client`); credentials in a private temporary option file | the MySQL / MariaDB command-line client |
| `http-api` | the URL of `api.php` (`assets/crek-php`, or anything implementing schema.sql §API) | HTTP; the API token from `db.token` in the `X-Crek-Token` header (required by api.php from crek 1.10), plus basic auth from `db.auth` when the web server adds it | network access to it |

Do not talk to the database any other way — no hand-written `curl` to the API, no `sqlite3`, no
`mysql` session: the script applies the same rules on every backend (which fields exist, empty
strings, contact links, known statuses, whole numbers for scores, rates and ids, `YYYY-MM-DD`
dates), and a hand-made request is where a backend difference or an escaping bug
slips in. If something cannot be done with the commands below, say so to the user rather than
improvising SQL.

## Commands

| Command | What it does |
|---|---|
| `info` | backend, location, row counts and `posting_text` (`{column, rows_with_text}`) — a connectivity check |
| `init` | creates the tables (`sqlite`: also the file) from `schema.sqlite.sql` / `schema.sql`, and adds the columns a database from an older crek lacks (`posting_text`, crek 1.13; it says `"migrated"`); safe to repeat. Not for `http-api` (the server owns its tables: the ALTER in `assets/crek-php/README.md`) |
| `jobs:list [--status S] [--search TEXT [--in-posting]] [--since YYYY-MM-DD] [--fields a,b] [--limit N]` | rows, newest `found_at` first. `--search` looks in title, companies, technologies, description, notes and both URLs (a LinkedIn posting number is found by its `source_url`); `--in-posting` adds the posting's own text (`posting_text`). `--fields` takes column names (an unknown one is an error); `--ids N,N` keeps only those rows. **`posting_text` is never in the output unless `--fields` names it — and a skill never names it in a list**: whether rows have a copy is `--fields id,has_posting_text` (computed by the database, the copies not read) |
| `jobs:get ID [--fields a,b]` | one row, with `contact_ids` / `contact_names`; `posting_text` only when `--fields` names it |
| `jobs:posting ID [--set FILE\|-] [--force]` | the row's `posting_text` as raw text on stdout (not JSON) — **one row**, read only when the task needs that posting's words (a form's question, a recruiter's question, before an interview). `--set` stores raw text from a file or stdin; the copy is normally made by `crek-posting-text.mjs`, never retyped. An empty input stores nothing; a row that already has a copy is refused without `--force` (so is `jobs:update` with `posting_text`) — on the user's word only |
| `jobs:add JSON` | a new row; prints `{"id": N}`. Empty strings are skipped; `technologies` may be a JSON array |
| `jobs:update ID JSON` | changes only the fields given; `""` sets NULL — except `status`, which always needs a value (`""` or `null` there is an error); `contact_ids` replaces the job's contact links |
| `jobs:append ID FIELD [--] TEXT` | adds `TEXT` as a new last line of `notes`, `communication`, `meetings` or `description` — the append-only logs — in one database statement, so parallel appends (several agents) all keep their line. Put the date at the start of `TEXT` yourself, as `DD.MM.YYYY: ` — always with the year (in `communication` followed by `→` for our application or a material we sent, `↻` for our reminder, `←` for theirs; a contact noted in `notes` gets `←` too — *Step 4* of the apply skill). Whoever writes a log line — the apply skill, an agent, the report — writes it this way. Write `--` before a `TEXT` that may start with `-` (everything after `--` is the text) |
| `jobs:delete ID` | removes a row (rarely right: a wrong posting is `declined` or `duplicate`, not deleted) |
| `jobs:latest [--source A,B]` | the newest `found_at`, optionally among these sources — the start of job-scan's time window |
| `contacts:list` | contacts with `job_count` |
| `contacts:upsert JSON` | inserts, or updates the contact with the same `name` + `company_name`; fields not given keep their value; prints `{"id": N}` |
| `contacts:update ID JSON` | changes only the fields given |
| `contacts:link JOB_ID CONTACT_ID[,…]` | adds links, keeps the existing ones |
| `contacts:delete ID`, `stats` | as named |

JSON comes from the argument, or from stdin with `-` or no argument — use stdin (a quoted heredoc)
for anything with quotes, newlines or text copied from a posting:

```bash
node "${CLAUDE_PLUGIN_ROOT}/assets/crek-db.mjs" --config crek.config.json jobs:add - <<'JSON'
{"title": "Platform Engineer", "agency": "Initech", "source": "justjoin.it",
 "source_url": "https://justjoin.it/job-offer/...", "status": "new", "match_score": 7,
 "technologies": ["Kubernetes", "Terraform"],
 "description": "…analysis…\nREF: JOB-7K2QX; traffit:48213"}
JSON
node "${CLAUDE_PLUGIN_ROOT}/assets/crek-db.mjs" --config crek.config.json jobs:append 1204 notes "30.10.2026: skipped without review"
```

Credentials stay in the config: never pass a password or token on a command line (other users
see it in `ps`). With `--api <url>` instead of a config, the scripts take the token from env
`CREK_TOKEN` and basic auth from env `CREK_AUTH`.

Output is JSON on stdout; an error is one line on stderr starting with `error:` and exit code 1
(2 for a wrong command line), database errors included (`CREK_DEBUG=1` adds the stack trace).
Unknown field names are refused with the list of valid ones, and so is an unknown `status` —
read the list rather than guessing again.

## Fields

`schema.sql` lists the columns and describes the statuses. The allowed `status` values are the
`ui.status.*` keys of `assets/i18n.json` (`new`, `applied`, `interview`, `offer`, `rejected`,
`declined`, `skipped`, `closed`, `duplicate`; `rejected` also for a silent rejection —
`pipeline.silence_status`, `assets/crek-silence.mjs`) — one list for crek-db.mjs, api.php and the web UI;
the stored value is the key, the labels per language sit next to it. Dates are `YYYY-MM-DD`
(`applied_date`, `response_date`); `found_at` and `updated_at` are set by the database. Fixed
phrases that go into `notes` and `communication` come from `assets/i18n.json` (`note.*`, `comm.*`)
in the resolved presentation language — see *Language* in `reporting.md`.

## The posting's own text — `posting_text`

**Who reads it.** Copies are read in bulk only by scripts — `crek-match.mjs`, `crek-dedupe-check.mjs`,
`crek-posting-text.mjs` compare them and hand back a result ("#812, 97% of the text in common"),
never the texts. A report uses the ordinary fields. The model reads the copy of **one** posting,
with `jobs:posting ID`, when that posting's words are needed (a form, a recruiter, an interview); a
judgement on two long texts that the scripts leave unsure goes to the comparing agent with those
two texts only. Never `jobs:list --fields …,posting_text` in a skill.

`posting_text` holds the posting as the employer wrote it, copied from the page by
`assets/crek-posting-text.mjs` (from the open tab, or from the intermediate file of a scan's deep
read) — never retyped or summarised by the model, never filled from `description`.
`description` is the other thing: the condensed posting, the fit analysis and the `REF:` line.
The copy stays when the posting closes or disappears, so it is what a comparison, a recruiter's
question or an interview a month later goes by.

**Format — CREK posting text** (`assets/crek-posting-format.mjs`, one definition for the copy,
the database and the comparisons): paragraphs separated by an empty line, a single line break
kept; `**bold**` and `*italic*`; lists as `- ` and `1. ` lines, nested by two spaces; section
headings as `## Heading` on a line of their own; a table as one line per row with the cells
joined by ` | `; a link as its text only, without the URL; no HTML, no attributes, no images,
emoji kept. At most 100 000 characters — a longer copy ends with `[… truncated by CREK at 100000
characters]`. `crek-db.mjs` and `api.php` refuse text that looks like HTML, and normalise only
whitespace. Comparisons (`crek-match.mjs`, `crek-dedupe-check.mjs`) and `--in-posting` read the
plain form, without the formatting marks, so `**Job no.:** JOB-7K2QX` and `Job no.: JOB-7K2QX`
are the same.

```text
## Requirements
- **Kubernetes** in production (EKS or GKE)
- *Terraform* or Pulumi
  - modules of your own

Salary | 150–180 PLN/h | B2B
```

**One posting, one text.** Texts are compared only for rows without a decision (`new`,
`skipped`); for a row of any other status a known URL is a duplicate, as before 1.13. A posting
met again with the **same** text (the same plain words) changes nothing. Under the same URL, an
**almost identical** text (95% or more in common **both ways** — a section added or cut is a
change, read and scored again) from the same company — or from another intermediary with a sign
of the same client — is the same posting after an edit: the row keeps its first copy. A **clearly different** text under the same URL is a
separate posting — its own row, never an overwrite of the copy (`crek-posting-text.mjs` reports
it as `different`, `crek-match.mjs` marks the hit `!` instead of `!!`). Anything in between is
flagged for the user's decision, never merged on its own (*Archive check* in the job-scan skill).
A shared reference number is the same recruitment, whatever the texts; the first copy stays.

**Filling in older rows** (rows recorded before 1.13, or whose copy was refused): wherever the
posting's page still exists, one status at a time, the most valuable first — `applied`, then
`interview`, `offer`, `new`. Boards without a login — the rows as JSON on stdin,
`crek-db.mjs jobs:list --status applied --fields id,source_url | node "${CLAUDE_PLUGIN_ROOT}/assets/crek-posting-text.mjs"
capture --urls - --keep-closed --config crek.config.json` (one tab of the script's own in CREK's
work window, a pause between pages, `--delay` to slow it down; a row that already has a copy is
skipped; `--keep-closed` keeps the text of a page that says the posting is closed but still shows
it; a missing page is left without one — and so is a page the posting redirected away from: the
board's home page, a list, a search, the company's page or an error page, refused as `redirected`
with the final URL as proof, `--keep-closed` or not). It can be stopped and run again.
`crek-posting-text.mjs audit --config crek.config.json` (read only) lists the copies that read as
a home page or list (`landing`) or share one text under 3+ URLs of a site (`shared`); on the user's
word `clear --ids … --confirmed` removes them (a backup in `tmp/crek-backups/` first) — the only
way a copy is removed.

`--in-posting` on an http-api reads every copy (in pages) to search their plain form: combine it
with `--status` when the archive is large. LinkedIn pages are never opened by the
script: open them one at a time like a person (*Boards you are signed in to* in
`ats-playbook.md`), "See more" by hand, and `capture --tabs <N>=<id>`. Where the page is gone,
the row stays without a copy — `description` is never copied in its place.

A database from before 1.13 has no `posting_text`: every read works as before, and a write of the
field stops with `run init` (`http-api`: deploy the new `api.php` and run the ALTER from its
README — an older `api.php` would drop the field silently, so `crek-db.mjs` does not send it
there). An older `api.php` also searched only titles and companies: `crek-db.mjs` notices (no
`features` in `GET stats`) and runs `--search` over the full list itself.

## Other scripts

`crek-match.mjs` and `crek-dedupe-check.mjs` read the pipeline through the same layer
(`--config crek.config.json`), fresh on every run: nothing is cached between runs, so a row written
a minute ago is always seen.
