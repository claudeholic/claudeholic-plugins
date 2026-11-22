# Bootstrap — the first run, when there is no `crek.config.json`

Every CREK skill starts by checking for `crek.config.json` in the project directory. When it is
missing, nothing else can work: say so in one line, offer this interview, and create the config
only after the user agrees. Never invent the answers and never continue the original request on
guessed criteria. Ask in the user's language (Polish unless they write otherwise), a few
questions at a time, not all at once. Where a point below names a `question.*` key, ask in the
words of that key in `assets/i18n.json` (EN / PL) — the same question an upgrade asks
(`assets/migrations.json`), so both say the same.

## The interview

**Start with the `linkedin-mcp` plugin — once the user agrees to the interview, before question 1.**
The plugin is **recommended, not required**: it gives Claude LinkedIn tools (job search, profiles,
messages) through the user's own LinkedIn session; without it CREK handles every LinkedIn step
through the browser (chrome-shared), and that works too. A posting itself is always read in the
browser, even with the plugin: there CREK copies its text into the pipeline at once
(`posting_text`), while the plugin's tools would hand the text only to the model. It is not a dependency of
CREK, so a fresh install of CREK does not bring it. Check locally — never by calling LinkedIn:

- **First, the tools in this session.** LinkedIn MCP tools among your tools or deferred tools —
  `mcp__plugin_linkedin-mcp_linkedin__*` (the plugin) or `mcp__linkedin__*` (a server the user
  configured by hand) — mean LinkedIn is covered: say nothing about it and go to the LinkedIn
  login question below.
- **Otherwise ask Claude Code**, in the project directory: `claude plugin list --json`, and look
  for an entry whose `id` starts with `linkedin-mcp@`.
  - **No entry** — not installed: show the message below.
  - **`"enabled": false`** — installed but disabled: say so in one line; it is turned back on with
    `claude plugin enable <id>` (or in `/plugin`, *Installed*), then `/reload-plugins`.
  - **`"enabled": true`, but no tools in this session** — installed after this session started,
    or its server does not start: suggest `/reload-plugins`. If `command -v uvx` finds nothing,
    add that the server runs through uv, which must be installed first
    (https://docs.astral.sh/uv/getting-started/installation/). Do not debug it further.
  - **`claude` not found, or the command fails** — you cannot tell: show the message below,
    starting with "if you don't have it yet" instead of "I don't see it".

The message when it is missing, in the user's language (Polish unless they wrote otherwise):

> **PL:** Zanim zaczniemy: nie widzę pluginu `linkedin-mcp`. Jest zalecany, ale nie niezbędny —
> daje mi narzędzia LinkedIn (wyszukiwanie ofert, profile, wiadomości) przez Twoją własną sesję
> LinkedIn. Same ogłoszenia i tak czytam w przeglądarce, bo tam od razu zapisuję ich treść w bazie.
> Bez pluginu CREK obsługuje LinkedIn przez przeglądarkę, tak jak człowiek, i to też działa. Żeby go dodać, wpisz `/plugin install linkedin-mcp@claudeholic-plugins`,
> a potem `/reload-plugins` — albo poproś, a zainstaluję go za Ciebie. Do LinkedIn w tym pluginie
> logujesz się sam, ja tego nie robię. Automatyzacja LinkedIn niesie ryzyko ograniczenia konta.
> Instalujemy teraz czy pomijamy?
>
> **EN:** Before we start: I don't see the `linkedin-mcp` plugin. It is recommended, not
> required — it gives me LinkedIn tools (job search, profiles, messages) through your own
> LinkedIn session. I read the postings themselves in the browser anyway, because there I save
> their text in the pipeline right away. Without the plugin CREK handles LinkedIn through the
> browser, like a person would, and that works too. To add it, type `/plugin install linkedin-mcp@claudeholic-plugins`,
> then `/reload-plugins` — or ask me and I'll install it for you. You sign in to LinkedIn for
> this plugin yourself; I don't do that for you. Automating LinkedIn carries a risk of account
> restrictions. Install it now or skip?

- **Installing.** By default the user types the command. Run `claude plugin install
  linkedin-mcp@claudeholic-plugins` through Bash only when the user asks you to. If
  `claudeholic-plugins` is missing from `claude plugin marketplace list`, it first needs `/plugin
  marketplace add claudeholic/claudeholic-plugins`. After installing, the user types
  `/reload-plugins` — this keeps the conversation. A restart of Claude Code works too but starts
  the interview over (there is no config yet), so if they prefer a restart, suggest doing it after
  the interview.
- **Signing in to LinkedIn for this server stays with the user.** The server uses the user's own
  LinkedIn session: on its first use it reuses a session from a local browser or opens a login
  window where the user signs in. The plugin's README (`installPath` from `claude plugin list
  --json`, *Requirements*) shows how to prepare the session in advance in their own terminal.
  CREK signs in with a stored password wherever its tools reach the login page — the chrome-shared
  browser and the fallback browser — but the server's login window is the server's own browser (a
  Patchright-managed Chromium) that none of CREK's tools can drive, so the LinkedIn password the
  next question offers to store cannot be used there: when that window opens, tell the user. Do
  not call the LinkedIn tools during the interview to "test" them. From the first use the rules
  in *LinkedIn* and *Boards you are signed in to* in `ats-playbook.md` apply: one call at a time,
  never in parallel with other LinkedIn work, no bulk searches; on a CAPTCHA, a security check or
  a warning, stop and tell the user.
- **"Skip" ends the topic.** Do not ask again and do not record the answer anywhere — the
  interview runs once, and without the plugin the other skills simply use the browser for
  LinkedIn. Whatever the answer, go on to the LinkedIn login question.

**Then the LinkedIn login for the browser — always, whether the plugin was already there, has just
been installed or was skipped.** When the shared chrome-shared profile has no LinkedIn session,
CREK signs in there with `credentials.linkedin` from the config (*LinkedIn* in
`ats-playbook.md`). Ask once, in the user's language:

> **PL:** Czy chcesz zapisać login i hasło do LinkedIn w configu? Użyję ich, gdy w przeglądarce
> zabraknie sesji LinkedIn. Uwaga: hasło trafia do modelu (Anthropic) jak cały config. Jeśli nie
> chcesz — zalogujesz się sam, kiedy poproszę.
>
> **EN:** Do you want to store your LinkedIn login and password in the config? I'll use them when
> the browser has no LinkedIn session. Note: the password reaches the model (Anthropic) like the
> rest of the config. If you'd rather not, you'll sign in yourself when I ask.

- **Yes** — take the login (usually the e-mail) and the password, and write them in step 13 as
  `"credentials": {"linkedin": {"user": "...", "password": "...", "login_method": "password"}}`.
  Do not repeat the password back in the conversation and do not sign in to "test" it.
- **No** — store nothing. When the browser later has no LinkedIn session, ask the user to sign in
  there and wait.
- **Either way**, on a CAPTCHA, a security check or a warning, stop and tell the user — a stored
  password does not change that. Then go on to question 1.

1. **Language** — which language reports, tables, notes and drafts should be in. CREK is made for
   the Polish job market and speaks Polish and English; Polish is the default, English is
   complete (for people working in Poland without Polish). Store a code or a name in
   `presentation.language` (`pl`, `en`, `Polish`); a language without a dictionary in
   `assets/i18n.json` gets English labels (see *Language* in `reporting.md`).
2. **Candidate data**: full name, email, phone, city/country, LinkedIn URL, and — optional, for
   forms and roles that ask — a GitHub profile (`candidate.github`) and a website or portfolio
   (`candidate.website`). Then, for the forms: the languages and their levels
   (`criteria.languages`, e.g. `{"pl": "native", "en": "C1"}` — forms ask, and postings require),
   the notice period or start date as it should be written (`criteria.availability`), and in a
   sentence why the search is happening and how urgent it is (`criteria.context` — it shapes
   recommendations, never filtering).
3. **Blockers** — the criteria that end a posting outright: contract types accepted (B2B /
   employment / both), minimum rate with unit and currency, work modes, and any narrow exception
   to them (a hybrid role may be acceptable in one city above one rate — ask for the shape of the
   exception, not just "sometimes"), geographic eligibility, technologies that disqualify a role
   when they are its core, working languages refused.
4. **Soft criteria** — technologies to ask about rather than reject (typically ones being learned
   right now), which role families to look for, which only under a condition and which to avoid
   (an avoided family costs a point in the score, `scoring.md`), and what makes a posting a
   priority regardless of coverage. Then three settings of how postings are judged — each can be
   left off:
   - **Dropping by title** (`criteria.title_filter`, `question.title_filter`) — should a scan drop postings by their title
     alone, before reading them? Say what it trades: fewer postings to read against the risk of
     missing a role with an odd name (often the interesting ones). Off → `{"enabled": false}`
     (every posting of a board's result list is read). On → phrases a title must contain
     (`require_any`) and/or phrases that drop it (`reject_any`), and whether a title of an avoided
     role family drops it too (`include_avoid_families`, the behaviour when not set).
   - **Target level** (`criteria.seniority`, `question.seniority`) — is the level of the role (junior / mid / senior /
     lead …) part of the fit? Yes → `{"enabled": true, "target": [...]}`: a posting stating
     another level loses a point, one stating none loses nothing. No → `{"enabled": false}`.
   - **Phrases that pull a posting down** (`criteria.penalty_phrases`, optional,
     `question.penalty_phrases`) — kinds of role
     not wanted whatever the coverage (e.g. annotating AI training data): each phrase with its
     own penalty in points, applied after the score, never below 1. None → leave it out.
5. **Rate policy**: what to quote by default and how far it may flex either way
   (`rate_policy.default.spread`), and where to aim inside a posted range.
6. **CV**: the **master CV** — the one a stranger would receive, ideally the published one
   (`cv.master`, a PDF) — and its public link when there is one (`cv.public_url`; forms and
   messages ask for it). Then:
   - **Where the candidate edits it** (`cv.master_source`, `question.cv_master_source`) — "In what do you edit your CV?" A
     `.doc` / `.docx` / `.odt` file: store its path; CREK then warns when it is newer than the PDF
     and exports the PDF from it (`assets/crek-cv-master.mjs`). Only the PDF: leave it out.
   - **The directory for the CVs sent** (`cv.dir`) — one subdirectory per application: the
     archive of what went out, never a template. Every CV for a posting is built anew from the
     plugin's template and the master CV.
   - **The language of the CVs** (`cv.language`, `question.cv_language`) — one fixed language (`"en"`, the default, or
     another code), the posting's language (`"posting"`) or ask each time (`"ask"`). This is not
     the language of the reports (question 1).
   - **A photo** (`cv.photo`, `question.cv_photo`) — a JPEG to put on CVs where the market expects one; none → leave
     it out.
   - **What may never appear on a CV** (`cv.rules`, `question.cv_rules`) — an employer to omit, a claim withdrawn, a
     technology not to list yet. Each rule in words; for a claim that must never appear, offer to
     add the exact phrases too (`{"rule": "…", "forbid": ["exact phrase", …]}`) — those are checked
     mechanically before every PDF and every upload (`assets/crek-cv-check.mjs`), the words by
     Claude's review of the CV text. Suggest narrow, literal phrases; keep the rule's words for
     what a phrase cannot catch.

   Then run the `crek:profile` skill to turn that CV into the skill inventory scoring depends on;
   without it, match scores are guesswork.
7. **When a form asks directly whether AI was used** (`conduct.ai_use_question`) — some forms and
   recruiters ask point-blank. Offer the three settings and store the answer:
   - `truthful` — Claude answers yes, truthfully and briefly (an assistant helps prepare and
     submit applications; the experience and the answers are the candidate's);
   - `user_answers` — Claude shows the question and the user writes the answer themselves;
   - `ask` — Claude asks each time what to do.
   Whatever the choice, Claude never denies using AI (see `conduct.md`). If the user does not want
   to decide now, leave the field out: that means `ask`.
8. **Accounts on job portals** (`conduct.account_creation`) — when a form cannot be sent without
   an account and none exists yet, may Claude create one on its own (`auto`), or should it ask
   each time (`ask`)? Not set means `ask`. Password resets of existing accounts are always asked
   about, whatever the answer.
9. **The pipeline's habits** (`pipeline`) — what an employer going quiet means (the first two
   in one question, `question.silence`):
   - **After how many days** without contact from the other side an application counts as silent
     (`pipeline.silence_after_days`, 21 when not set).
   - **What it becomes then** (`pipeline.silence_status`): `rejected` — a silent rejection (it
     counts against the company in `exclude_rejecting_companies` like any rejection), `closed` —
     nobody's no, or `keep` — the status stays and the report only lists it (the default).
   - **Follow-ups** (`pipeline.follow_ups`): never chase a silent employer (`never`), ask each
     time (`ask`, the default) or suggest a reminder (`suggest`); and the default next move once
     an application is closed (`pipeline.after_closing_a_thread`: `scan`, `summarise`, `ask`).
10. **Mail and browsers** (`mail`, `browser.browsers`) — what CREK may use when a site sends a code
   by e-mail or puts up a CAPTCHA. Ask, a few at a time:
   - **Mail access.** Look first: mail tools among your tools or deferred tools — a claude.ai
     connector (e.g. Gmail: `mcp__claude_ai_Gmail__*`) or a mail MCP server. Name what you see and
     ask whether this is the candidate's job-hunt mailbox (the one in `candidate.email`). Yes →
     `"mail": {"access": "mcp", "name": "...", "tool_prefix": "...", "search_tool": "...",
     "read_tool": "..."}` (Gmail connector: `search_threads`, `get_message`). No tools, or another
     mailbox → `"access": "none"`; a connector can be added later in claude.ai (Settings,
     *Connectors*) and set up with the `crek:browsers` skill.
   - **Permission** (`mail.read_verification_codes`, only with access): may CREK read a
     verification code or link from the mailbox on its own, or should it ask each time? Say what
     "on its own" means: the newest message from the site it is signing in to, read only, only the
     code or that site's one verification link — never anything else in the mailbox. Not set means
     ask.
   - **Browsers, in the order of use.** chrome-shared is the default and the first. Ask whether
     to add a fallback browser for pages that block chrome-shared with a CAPTCHA or an anti-bot
     check — none (only chrome-shared), one, or several in order. For each: which browser, its
     debugging port, which profile — **recommend a separate profile** and say plainly what a
     debugging port on the everyday profile means (*Working in another browser* in
     `ats-playbook.md`: every program on the machine can drive it and read every site it is
     signed in to); whether it is the user's own profile (`user_profile`); the command that starts
     it with the port (`start_command`) and whether CREK may run it itself (`may_start`). Google
     Chrome 136 and later ignores `--remote-debugging-port` on its default profile directory;
     other Chromium-based browsers may not — the check tells.
   Write `browser.browsers` with chrome-shared first (`{"name": "chrome-shared", "type":
   "chrome-shared"}`) and the fallbacks after it. After step 13, offer to verify it all with the
   `crek:browsers` skill (each port answers, one background tab opened and closed, the mail tools
   answer). An answer "skip" leaves both out: chrome-shared alone, codes asked from the user.
11. **Database backend.** Default to `sqlite` and only go further if the user asks — the web UI is
   a convenience, not a requirement. Whatever the backend, every skill reads and writes it through
   `assets/crek-db.mjs` (see `database.md`).
   - `sqlite` (default, zero setup, Node >= 22.13): `"db": {"backend": "sqlite", "path_or_url":
     "crek.db"}`, then create it with `node "${CLAUDE_PLUGIN_ROOT}/assets/crek-db.mjs" --config
     crek.config.json init`.
   - `mysql`: an existing MySQL / MariaDB database the user controls. Needs the `mysql` or `mariadb`
     command-line client on this machine. `"path_or_url": "mysql://user@host:3306/database"` (add
     `?ssl=required` for a server over the network), `"auth": "user:password"`; then `init`
     creates the tables.
   - `http-api`: the bundled PHP web app (`assets/crek-php/`) or another implementation of the
     contract in `schema.sql` §API: `"path_or_url": "https://host/path/api.php"`, `"token":
     "<API token>"`, and `"auth": "user:password"` only if the web server adds HTTP basic auth
     in front (an extra layer — it never replaces the token). The tables are created on the
     server. **The token:** api.php from crek 1.10 answers nothing without it. Generate one with
     `openssl rand -hex 32` (32 random bytes, 64 hex characters), write it into **both** configs —
     `$api_token` in the server's `config.php` and `db.token` here — and tell the user that
     the browser UI needs the same value sent as an `X-Crek-Token` header by a header extension
     (`assets/crek-php/README.md`, *Access*). Do not print the token back into the conversation
     more than needed. An older api.php without a token keeps working without `db.token`.
   Mention that the bundled UI runs on SQLite too, with no web server to install — but it needs
   **PHP** (the command-line interpreter with SQLite: `php-cli php-sqlite3` on Debian/Ubuntu;
   check with `php -m | grep -i pdo_sqlite`). If the user wants it: **copy**
   `${CLAUDE_PLUGIN_ROOT}/assets/crek-php` into a directory of the user's (e.g. `crek-php/` next
   to `crek.config.json`) — never run it from the plugin's directory, which a plugin update
   replaces together with any `config.php` in it. In the copy: `config.php` from
   `config.php.example` (`chmod 600`), the API token, Option A pointed at the absolute path of
   `crek.db`, optionally `$ui_lang` / `$ui_theme` (the UI also has switches for both); add
   `crek-php/config.php` to the project's `.gitignore` if it is a git repository; start it there
   with `php -S 127.0.0.1:8080`, and set up the header extension in the browser. Offer the
   MySQL + web-server route only to users who want the board reachable from other devices; it
   needs the token (always) and HTTPS, basic auth optionally. See `assets/crek-php/README.md`
   for all three levels.
12. **Tooling**: any house style for user-facing output (`presentation.rules`) — reports, drafted
   messages and cover letters (a model letter the user likes goes here too). Resolve the browser
   binary used as the HTML->PDF fallback with `command -v` and store it — do not assume
   `google-chrome` exists.
13. Write all of it to `crek.config.json` in the format of `assets/crek.schema.json`
    (`version: 2`), then record that it is up to date with this plugin — `node
    "${CLAUDE_PLUGIN_ROOT}/assets/crek-config-check.mjs" crek.config.json --mark-migrated` sets
    `crek_version` to the plugin's version (a new config has no upgrade steps to go through) —
    `chmod 600` it, keep it out of version control (below), run the config check
    and confirm to the user. Never ask for these again — future sessions read the file.

## Points worth raising because they are easy to get wrong

See `assets/crek.schema.json` for every field, with a note on each explaining what it is for.

- `criteria.blockers.min_rate` fails a posting only when the **top** of its range is below the
  floor. A range straddling the floor is negotiable, and a posting with no rate at all is not
  blocked — it is reported as unverifiable.
- `criteria.blockers.work_mode_exceptions` is where "remote, but one office day a month is fine"
  lives. Write the condition out; a vague exception is applied inconsistently.
- `cv.master` must be the master CV, never a variant tailored to a posting — scoring a posting
  against a CV written for it returns a perfect match and means nothing. The CVs in `cv.dir` are
  the archive of what was sent; nothing is ever copied from them into a new CV.
- `cv.rules` — one place for every ban on CV content. A ban kept anywhere else (a project's notes,
  a memory) is invisible to the check before upload.
- `presentation.language` — the language you report and write to the user in. Ask explicitly; do
  not infer it from the posting or the candidate's location.
- `browser.browsers` — the order is the order of use: the first entry does all the work, the
  next ones are only tried after a CAPTCHA or an anti-bot check in the one before. An everyday
  profile on the list is the user's informed choice, never a default.
- `browser.pdf_command` — resolve once with `command -v` from `google-chrome`,
  `google-chrome-stable`, `chromium`, `chromium-browser`, `brave-browser` and store the hit.
- `agents` — the model of CREK's agents (scan agents, the login-board agent, deep-read agents,
  the cheap comparing agent).
  Not asked: leave it out — the plugin's default — unless the user names a model for them; then
  write it to `agents.model` as an alias (the newest of a family) or a full model ID (one fixed
  version), as `agent_model` in `assets/crek.schema.json` describes.

## What the config holds, and where it goes

Sensitive values — portal passwords in `credentials`, the database login in `db.auth`, the API
token in `db.token` — live only
in this file: never hardcode them anywhere else. Tell the user plainly that Claude reads this file
to do its work, so its content, passwords included, is sent to the model (Anthropic's API) like
the rest of the conversation; if that is not acceptable for a password, leave it out and let
Claude ask for that login when it is needed.

**Out of version control.** If the project directory is a git repository (`git rev-parse
--is-inside-work-tree`), add `crek.config.json`, the SQLite file (`crek.db`, plus `crek.db-wal`
and `crek.db-shm`), the CV directory and CREK's working directories — `tmp/` next to the config
(`tmp/crek-backups/` holds copies of the config with its passwords, `tmp/crek-postings/` copies of
postings) and `crek-upload/` (the CVs prepared for upload) — to its `.gitignore` — ask before editing a `.gitignore`
the user maintains. `crek-config-check.mjs` warns when git tracks any of them.
