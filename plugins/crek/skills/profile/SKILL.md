---
name: profile
description: "Czyta główne CV kandydata i buduje z niego profil umiejętności, wobec którego CREK ocenia ogłoszenia. Używaj, gdy użytkownik pisze np. „zmieniłem CV”, „zaktualizowałem CV”, „przeczytaj CV od nowa”, „odśwież profil umiejętności”, przy wywiadzie startowym i gdy inny skill zgłasza nieaktualny profil. EN: read the master CV and turn it into the skill inventory postings are scored against. Use at bootstrap, after the CV changes ('I updated my CV') or when another skill reports the inventory as stale."
---

**Plugin root: `${CLAUDE_PLUGIN_ROOT}`** — commands in `references/*.md` (and in the other CREK skills' references) write `${CLAUDE_PLUGIN_ROOT}`, which is filled in only in this file, not there and not in the Bash tool: always run them with the path above in its place.

**After an update of CREK** the path above holds the new version; a command written from an earlier load of this skill (an older version's path) is refused by CREK's hook with the reason. Then load this skill again and follow its new text — the scripts and the rules may have changed. The same for prompts you prepared for agents.

# Profile — what the CV actually claims

Match scores are coverage: how much of a posting's requirements the candidate can evidence. That
only works if "what the candidate can evidence" is a fixed, written list rather than whatever the
model remembers mid-conversation. This skill produces that list.

**The master CV is the only source.** `cv.master` in `crek.config.json` — the CV a stranger would
receive, the one behind `cv.public_url` — or, when the candidate edits it in another format,
`cv.master_source` (the `.doc` / `.docx` / `.odt` the PDF is exported from). The CVs in the CV
directory are the archive of what was sent and must never be read here: a CV written for a
posting always covers that posting, so scoring against it would return a perfect match every time
and mean nothing.

**The CV and the inventory change together, both ways, and only with the user's yes.** The
inventory says what the CV claims; when one moves and the other does not, scoring describes a CV
nobody sends. So:

- **The CV changed** (the check reports a new checksum, or the user says so): rebuild the
  inventory from it (*Procedure*), then **show the user what that does to the skill list** before
  writing anything — skills added, removed, a level or a last-used date changed, each with the
  line of the CV behind it — and write only what the user accepts. A claim the CV dropped is
  often one that must not come back in a tailored CV either: offer to add it to `cv.rules` as a
  ban with its exact phrases (`{"rule": "…", "forbid": ["…"]}`), on the user's word.
- **The skill list is to change** (the user says "I know X now", "drop Y", "Z is expert"): the
  inventory must stay what the CV shows, so first ask whether the CV should change too, and how —
  propose the line. Change the inventory only together with the CV (the user edits the master
  CV; then rebuild from it), never the inventory alone.
- Nothing is changed in either without the user's explicit agreement; a CV built for a posting
  between the two changes is rebuilt from the new master CV (cv-factory.md).

## Procedure

1. **Read the config** — `crek.config.json` in the project directory. If it does not exist, this
   is the first run: tell the user, offer the bootstrap interview
   (`../apply/references/bootstrap.md`, which calls this skill at its CV step) and build the
   inventory as part of it. Check `cv.master` exists (absolute, or relative to the config). If anything looks off, run
   `node "${CLAUDE_PLUGIN_ROOT}/assets/crek-config-check.mjs" crek.config.json`. When the check says the config is for an older CREK and lists **upgrade steps**, handle them as *Upgrade steps* in the apply skill's Step 0 before going on (the user may defer any).

2. **Extract the text**: `node "${CLAUDE_PLUGIN_ROOT}/assets/crek-cv-master.mjs" text --config
   crek.config.json` — from `cv.master_source` when it is set (LibreOffice, or `catdoc` for
   `.doc`), else from the PDF (`pdftotext`); it says which. When `cv.master_source` is newer than
   the PDF (`crek-cv-master.mjs status`), offer to export the PDF first (`crek-cv-master.mjs export
   --config crek.config.json --write-master`, on the user's yes — the PDF is what employers get)
   so the inventory and the PDF describe the same CV. Without the script: `pdftotext -layout
   <master.pdf> -`; if `pdftotext` is missing, open the PDF in the browser through chrome-shared
   and read it there.

3. **Build the inventory.** For every skill the CV genuinely claims, record:
   - `name` — as a recruiter would search for it
   - `level` — `expert` / `strong` / `working` / `exposure`, from how the CV presents it
   - `last_used` — `YYYY-MM` or `current`, taken from the employment dates the skill sits under
   - `evidence` — which employer or project shows it
   - `aliases` — other names postings use (EKS ↔ Kubernetes, Postgres ↔ PostgreSQL)

   Also collect `domains` (payments, banking, telco, media — postings often ask for industry rather
   than technology), `roles`, `certifications`, `education` (degrees and postgraduate studies — postings often require a degree), `years_experience` and `headline`.

   Two rules decide quality here. **Claim nothing the CV does not show**: if it is not on the page,
   it is not in the inventory, however sure you are that the candidate can do it — the inventory is
   what can be defended in an interview, not what is true in general. And **record recency
   honestly**: a technology last touched two years ago is not the same as one used daily, and a
   posting demanding expert level in it is a gap, not a match. Getting this wrong produces
   applications that fall apart at the technical stage.

4. **Ask the user about gaps.** Technologies that keep appearing in postings and are absent from the
   CV go into `gaps`, with whatever the user says about them — being learned, deliberately avoided,
   used but not worth listing. This is the list the reports will quote, so it is worth getting from
   the user rather than inferring.

5. **Show the changes, then write** — against the inventory there was (when there was one): what
   is added, removed or changed, as above; the user accepts or corrects. Then write it back to
   `profile_inventory` in the config, with `generated_at` and
   `source_sha256`, and set `cv.master_sha256` to the same value — the SHA-256 of the master CV
   (`sha256sum <master.pdf>`). Both fields, always together: `crek-config-check.mjs` compares each
   with the file on disk, and the checksum is what lets other skills notice the CV has moved on
   without the inventory following it.

6. **Report**: how many skills, which domains, and the gaps — so the user can see what the pipeline
   will be scoring against and correct it now rather than after ten applications.

## When it is stale

`crek-config-check.mjs` compares `cv.master_sha256` and `profile_inventory.source_sha256` with the
file on disk on every run. A mismatch means the CV changed: rerun this skill before scoring
anything. Do not patch the inventory by hand
in passing — a half-updated inventory is worse than an obviously old one, because nothing flags it.
