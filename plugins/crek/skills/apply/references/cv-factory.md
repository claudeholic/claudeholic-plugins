# CV factory — one script per variant, HTML → PDF

## The pattern

Each CV sent for a posting is a self-contained Python script in its own directory under the CV
directory from config (`cv.dir`). The script holds all content as Python data structures
(competence rows, experience entries, earlier experience, certificates) and renders a single HTML
file, which is then printed to PDF.

**Every CV is built anew, from two sources only.** The script is a fresh copy of the plugin's
template, `assets/cv-template/build_cv.py`; its content comes from the master CV (`cv.master`)
and `profile_inventory`, within `cv.rules`. The directories already in `cv.dir` are the **archive
of what was sent** — written against an older master CV and older rules — and never a template:
no script, sentence or file of theirs is copied, no "closest existing variant" is looked for, and
no PDF of theirs is sent again, to the same company either. A CV that has to go out again (a
recruiter asks for it a week later) is built anew into a directory of its own (`AcmeCorp_37b`).
Building anew is cheaper than it looks: reading and verifying an old CV against today's master
CV costs as much as writing it, and skipping that verification is exactly how a withdrawn claim
reaches an employer.

### Naming — this matters more than it looks

**Directory: `<Company>_<job id>`** — e.g. `CV/AcmeCorp_37/`. The id ties the directory to the
pipeline row, so no date is needed. One directory = one application: script, photo, HTML and PDF
together. The PDF sitting there IS what was sent — no separate archive to keep in sync. If a
second CV ever goes to the same posting, add a letter: `AcmeCorp_37b`.

**File: always the same neutral name** — `<Firstname>_<Lastname>_CV.pdf`. Never encode the
variant in the filename (`..._CV_SRE.pdf`, `..._CV_Data_Engineer.pdf`). The filename is metadata the
employer sees in the attachment, and a tailored name tells them the CV was written for their
posting specifically. The directory carries that information; it never leaves the candidate's disk.

**The same applies to PDF metadata.** Chrome copies the HTML `<title>` into the document's Title
field, visible in file properties — so the template's title must be plain `<Firstname> <Lastname> - CV`,
not the tailored headline. Check it with `pdfinfo` if unsure.

Record the directory name in the pipeline row (`cv_dir` column), so it is always clear which CV
went where and it can be rebuilt from its script.

**A cover letter, when the form wants one as a file, lives in the same directory** — the folder is the
whole application, not just the CV. Same neutral naming for the same reason: `<Firstname>_<Lastname>_Cover_Letter.pdf`,
built by its own script beside `build_cv.py`, with a plain `<Firstname> <Lastname> - Cover Letter` title.
One `cv_dir` value still covers everything that went out.

Watch the field label, not the field name. A textarea called `coverLetter` in the page source may be
labelled "How did you hear about this job?" on screen — fill in what the label says, not what the name
suggests.

### Rendering

Print through the browser that chrome-shared already keeps running — no second Chrome, no
dependency on what the binary happens to be called on this distribution — always with the config
and the pipeline row's id:

```bash
python3 build_cv.py && node "${CLAUDE_PLUGIN_ROOT}/assets/html-to-pdf.mjs" <generated>.html \
  --config crek.config.json --job <job id>
```

Before printing, the script checks the HTML's visible text against the bans of `cv.rules`
(*Before a CV leaves the disk* below): a hit means no PDF, exit 1, and the hits listed — rewrite
the sentence from the master CV and build again. After printing it writes the stamp
`crek-build.json` next to the PDF. Without `--config` it prints as before, with a warning: such a
PDF has no stamp and the check before upload refuses it.

The output path defaults to the input with `.pdf`; pass a second argument to override, and
`--port N` if the browser listens somewhere unusual (the script tries `CS_CHROME_PORT`, 9226,
9227, 9222 in that order). Needs Node >= 22 for the built-in WebSocket.

Paper size and margins come from the `@page` rule in the CV itself (`preferCSSPageSize`), and
backgrounds are printed — without that the header colour and zebra rows come out white.

Fallback, if chrome-shared is not available: the same command. When no chrome-shared port answers,
`html-to-pdf.mjs` runs the browser binary of `browser.pdf_command` headless (`--headless
--disable-gpu --no-pdf-header-footer --print-to-pdf=…`) — after the same check, and with the same
stamp, so its PDF can be uploaded like any other. The binary name varies (`google-chrome`,
`google-chrome-stable`, `chromium`, `chromium-browser`, `brave-browser`): resolve it with
`command -v` and store the hit in the config as `browser.pdf_command`. Never call the binary by
hand for a CV: a PDF printed outside `html-to-pdf.mjs` has no stamp and the check before upload
refuses it. Both routes produce the same document — verified page-by-page at pixel level.

The template with placeholder data lives in the plugin: `assets/cv-template/build_cv.py`. For
every posting: a new directory `<Company>_<job id>`, a fresh copy of the template, the data filled
in from the master CV (`crek-cv-master.mjs text --config crek.config.json` gives its text) and the
inventory, the photo copied from `cv.photo` as `foto.jpeg` when there is one, then rendered as
above.

**Language.** `cv.language` decides it: a language code (`"en"` when not set) — every CV in that
language, whatever the posting's, the competence table's row labels included; `"posting"` — the
posting's language; `"ask"` — ask the user for each posting. Not the language of the reports
(`presentation.language`).

## Tailoring (per job posting)

1. **Headline** (`<h1>`): mirror the role, e.g. "Backend Engineer – Python, PostgreSQL & Event
   Streaming" for a data-heavy ad. Echo the posting's own vocabulary.
2. **Profile paragraph**: 6–10 lines; lead with the 2–3 things the posting cares about most,
   with concrete numbers ("cut p95 latency from 800 to 120 ms", "led a team of five"). A subtle
   nod to the ad's phrasing works well.
3. **Competence table**: reorder rows so the posting's top requirements come first. Use the ad's
   vocabulary in the row labels, in the CV's language (`cv.language`). Do not pad rows with
   unknown tech.
4. **Experience bullets**: reorder within each job so the most relevant achievement is first;
   rephrase honestly toward the posting's focus. Same facts, different spotlight.
5. **Market conventions**: EU/PL → photo + GDPR consent footer OK, A4. US employers → NO
   photo, no GDPR footer, Letter size, contact line under the name.

## Honesty rules (hard)

- `cv.rules` in the config are part of these rules — the candidate's own bans (an employer to
  omit, a claim withdrawn, a technology not to list yet). Read every one before writing; the ones
  with `forbid` phrases are also checked by script.
- Only what the master CV shows: no sentence from an earlier CV, from a project's notes or from
  memory of an earlier session — a claim the master CV no longer makes is withdrawn.
- Only technologies the candidate actually knows. If a posting's key requirement is missing,
  the CV stays silent about it — the gap is addressed in conversation, never papered over.
- No invented employers, dates, or inflated durations. Omitting a job entirely (e.g. a
  very short stint) is allowed and sometimes wise — keep it consistent across all variants
  and note the policy in config or the variant script's docstring.
- Watch dates: "present" only if the candidate is formally still employed.

## Technical notes

- Photo embedded as base64 (`foto.jpeg` copied into each variant dir) — single-file HTML.
- Keep one shared visual style across variants (colors, font, spacing) so the CVs look like
  one person's brand. The template encodes: Carlito/Calibri 10pt, heading color #1F4965,
  gray #595959, zebra rows #F3F6FA, `page-break-inside: avoid` on jobs.
- After generating, copy the PDF into the project workspace — browser file-upload tools typically
  only accept files under configured workspace roots — into a folder of this application's own,
  `crek-upload/<cv_dir>/<Firstname>_<Lastname>_CV.pdf`, never loose in the workspace root, where
  same-named files of earlier applications pile up and one of them gets uploaded by mistake. The
  check before upload finds the copy's stamp by its checksum.
- Read the produced PDF (visual check: page count, no orphaned sections) before sending, and
  show it to the user for approval.

## Before a CV leaves the disk

Bans on CV content have one home, `cv.rules` (an item is prose, or `{"rule": "…", "forbid":
["exact phrase", …], "since": "YYYY-MM-DD"}` — a phrase is literal, case-insensitive, at word
edges). Three checks, each with `assets/crek-cv-check.mjs`:

1. **Before the PDF** — `html-to-pdf.mjs --config crek.config.json --job <id>` (above): a banned
   phrase in the visible text, no PDF.
2. **Before the user sees it** — `node "${CLAUDE_PLUGIN_ROOT}/assets/crek-cv-check.mjs" --config
   crek.config.json --pdf <the PDF> --text` checks the PDF's text again and prints it; then read
   that text against every rule of `cv.rules` in words (`--rules` lists them) and name any that
   may be broken in other words than its phrases — a paraphrase the script cannot see. Fix it
   before showing the CV; say what you checked.
3. **Right before the upload** — immediately before `upload_file` (or `DOM.setFileInputFiles`) on
   the form: `node "${CLAUDE_PLUGIN_ROOT}/assets/crek-cv-check.mjs" --config crek.config.json --pdf
   <exactly the file going into the form> --job <id> --upload`. It passes only the PDF that went
   through check 1 for this job (its checksum against the stamp), never sent before, built from
   today's master CV and today's rules, with no banned phrase, a neutral file name and Title.
   Anything but exit 0 — no upload; tell the user what it said:
   - 1 — a banned phrase: rewrite and rebuild;
   - 3 — the master CV (or its source document) or the rules changed since the build: **build the
     CV anew** from the current master CV (a rules change alone: `--recheck` re-checks the text);
   - 4 — not the checked file, another job's CV, one already sent, no stamp (a PDF from the
     archive or printed without `--config`), or a wrong file name or Title: build it for this job.

These checks are steps of the skill, not a lock: nothing in Claude Code stops an upload that skips
check 3 (CREK has no hooks). Run it every time, and say in the report that it passed.

After the confirmation page of a sent application, mark the CV as sent: `crek-cv-check.mjs
--config crek.config.json --mark-sent <the PDF> --job <id>` — from then on it is archive, and the
check refuses to upload it again.

The check reads the whole text of the HTML, hidden parts included: text hidden with CSS
(`display: none`, a white font) counts like visible text — keep the CV free of hidden text.

**A CV not meant for one posting** (a recruiter asks for "your CV", a profile on a portal) is built
the same way, anew, in a directory of its own, `General_<YYYYMMDD>` under `cv.dir`, with
`--job general` instead of a row id — `html-to-pdf.mjs --config crek.config.json --job general`,
`crek-cv-check.mjs … --job general --upload`, `--mark-sent … --job general`. It is never uploaded
for a posting (the check refuses it: a posting gets a CV of its own), and once sent it is archive
like any other. Record where it went in the `communication` of the row it concerns, if any.

Changing the master CV invalidates every CV built and not yet sent: when check 3 says so, the CV
is rebuilt, not patched. The archive is never audited or rewritten — what went out stays as it
went out.
