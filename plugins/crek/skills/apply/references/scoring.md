# Scoring a posting

One definition, used by both skills, so that a score from today's scan means the same as one from
three weeks ago.

**Match score is coverage of the posting's mandatory requirements by the master CV.** Not a feeling
about fit, not a weighting of what seems important — coverage, computed the same way every time.

## Step 1 — blockers are minuses, not a filter

Check `criteria.blockers` from `crek.config.json`, but do not throw a posting away because one fails.
The user decides whether a blocker is really a deal-breaker for this particular posting — an
employment-contract (UoP) offer at a strong rate, a hybrid role one city too far — and they can only decide about what they
see. So a posting that fails a blocker is still read, scored and reported like any other; the
failure lowers its score (Step 4) and appears first in Cons (Minusy) with the specific value that failed.

One case is the exception, because applying is impossible: `locations` — the posting is closed to
the candidate's country. It is still listed in the report, with `—` as the score and the reason in
Cons, but not scored.

`exclude_rejecting_companies` is a minus like the others, not an exclusion. Agencies in particular
recruit for many clients through different recruiters and hiring managers who do not know each other,
so a no from one of them says little about the next role. Name the earlier rejection in Cons with
`report.value.earlier_rejection` from `assets/i18n.json` (EN `earlier rejection #19, 09.09 —
different client` / PL `odrzucenie #19, 09.09 — inny klient`) so the user can judge whether it is
the same door.

| Blocker | Fails when |
|---|---|
| `contract_types` | the posting offers none of the accepted forms (an employment-only posting for a B2B-only candidate) |
| `min_rate` | the **top** of the posted range is below the floor. A range straddling it is not blocked — it is reported with the floor noted |
| `work_modes` + `work_mode_exceptions` | the mode is unacceptable and no exception applies. Exceptions are narrow: read city and rate conditions literally |
| `reject_core_technologies` | the technology is the **core** of the role, not merely a tag among many |
| `reject_languages` | a rejected language is required for the work |
| `exclude_rejecting_companies` | the company already said no to this candidate (check the pipeline: `status=rejected` only, a silent rejection — `note.silent_rejection`, `pipeline.silence_status` — included; `declined` is the candidate's no to one posting, `skipped` is no decision at all, `closed` nobody's no; none of them counts) |
| `locations` | the posting is not open to the candidate's country |

A posting with **no rate at all** is not blocked. Report it with the rate column as "not disclosed",
because an unverifiable criterion is different from a failed one.

`criteria.soft.ask_before_reject` is not a blocker. When one of those technologies is a core
requirement, ask the user — that is the whole point of the list.

Three more minuses of one point each, worked out like a blocker and named in Cons right after the
blockers — the posting is still scored and shown:

- **A role family to avoid** — the posting's role is one of `criteria.soft.role_families.avoid`
  (`report.value.avoided_family`). Whether such a posting is dropped by its title before anyone
  reads it is a separate setting, `criteria.title_filter` (job-scan step 4); a posting that got
  here is scored with this minus.
- **A level outside the target** — only when `criteria.seniority.enabled` is true: the posting
  states a level (in its title or body: junior, mid, senior, lead, …) that is not in
  `criteria.seniority.target` (`report.value.level_outside_target`). A posting that states no
  level costs nothing. Not set or `enabled: false` — the level is never scored.
- Nothing else: the posting's main programming language missing from the inventory is **not** a
  minus by itself — only when the posting lists it among its mandatory requirements, and then as
  a missing requirement in Step 4, not as a blocker.

## Step 2 — list the requirements

Read the posting and write out its requirements, separated into **mandatory** and **nice-to-have**
exactly as the posting separates them. Keep them at the granularity the posting uses; do not merge
"AWS" and "EKS" into one just because both are Amazon, and do not split "CI/CD and release
management" into two.

Watch for the same posting listing requirements twice with different weightings — job boards often
re-sort them. The posting body wins over the board's tag list.

**Mark the core.** Of the mandatory requirements, mark the ones that are what the job is about —
the technology or skill the role is built around, the one the title, the first lines and the
responsibilities keep returning to (a "Kubernetes Platform Engineer" — Kubernetes; a "Go backend
developer" — Go), usually one to three. Not a long tag list, not soft skills. Core requirements
weigh twice as much in Step 4, covered or missing alike.

**A requirement with options** ("Terraform, CloudFormation or ARM", "Python or Go") is one
requirement with options: covered when any one option is covered, partial when the best option
is partial — and never a minus for the options the candidate does not have.

## Step 3 — check each against the inventory

For every requirement, compare against `profile_inventory` (built by the `crek:profile` skill) and
assign one of three states:

- **covered** — the inventory has it at the level the posting asks for, used recently enough to
  defend in an interview
- **partial** — related but not the same, or the right skill at a lower level or several years
  stale (for a requirement with options: the best option, Step 2). GitLab CI against a GitHub Actions requirement; Terraform last used two years ago against
  "expert, daily". Counts as half
- **not covered** — absent

Record *why* for each partial and each miss, in the posting's own words. "CI/CD only in GitLab
CI, GitHub Actions never used" is usable in the report and in the application; "partial" alone is not.

## Step 4 — compute

```
weight    = 2 for a core requirement, 1 for any other mandatory one
coverage  = Σ weight × (1 covered | 0.5 partial | 0 missing) / Σ weight
score     = round(coverage × 10) − 1 × (failed blockers + level outside the target + avoided
            role family), clamped to 1–10
```

The weight counts in the numerator and the denominator alike: a covered core requirement lifts
coverage twice as much, a missing one pulls it down twice as much. The score is still coverage —
a proportion of what was asked, not a sum of minuses.

Do the arithmetic with `assets/crek-score.mjs`, not by hand — the same numbers in every agent and
every run, and Step 6 applied after it:

```bash
echo '[{"title": "Platform Engineer", "text_file": "<the copy from crek-posting-text.mjs>",
        "mandatory": [{"req": "Kubernetes", "state": "covered", "core": true},
                      {"req": "Terraform, CloudFormation or ARM", "options": [
                        {"name": "Terraform", "state": "missing"}, {"name": "CloudFormation", "state": "covered"}]},
                      {"req": "Go", "state": "missing"}],
        "blockers_failed": ["min_rate: top of range 120 < 150 PLN/h"], "level": "senior", "avoided_family": null}]' \
  | node "${CLAUDE_PLUGIN_ROOT}/assets/crek-score.mjs" --config crek.config.json
```

It prints the score and the minuses for Cons; the requirements, their states and the core marks
are the reader's judgement (Steps 2–3), the script only counts. Its warnings are part of the result: say them
in the report. A posting it could not score (`"score": null` — no mandatory requirements listed,
a bad state) is recorded without `match_score` and shown with `—` in the Match column and the
reason in Comments — never with a made-up 1.

Each failed blocker costs one point, no more. A blocker is a
negative the user can often negotiate around, and so can the company; ranking it far below a genuinely
weak match would hide exactly the postings where a conversation is worth having.

Nice-to-have requirements do not enter the score. They are reported separately as `n/m`, because
they answer a different question — not whether the candidate qualifies, but how much of an edge
they bring.

Two consequences worth stating, since they look like bugs otherwise: a posting with three loose
requirements can outscore one with fifteen precise ones, and a posting whose mandatory list is
mostly soft skills will score high on coverage while saying little about the technical fit. The
score is a measure of match to *what was asked*, not of how good the job is.

## Step 5 — what goes in the report

- **Pros** (`report.col.pros`, PL Plusy) — the covered mandatory requirements that matter most, named concretely
- **Cons** (`report.col.cons`, PL Minusy) — the failed blockers and the other one-point minuses
  first, then the uncovered mandatory requirements and the partials with their reason, and last
  the penalty phrases of Step 6 (`report.value.penalty_phrase`, EN `"data annotation" in the
  posting −3` / PL `„data annotation” w ogłoszeniu −3`)

Neither column carries opinion. Anything that is not a requirement of this posting — the agency
model, the size of the company, a hunch about the team — belongs in the one-line verdict, not here.

## Step 6 — penalty phrases, at the very end

`criteria.penalty_phrases` lists phrases that mark a kind of role the candidate does not want
whatever the coverage, each with its own penalty in points. After the score of Step 4, look for
each phrase in the posting's title and its text (case-insensitive, at word edges — the copy in
`posting_text` or the text read): every phrase found takes its points off, the penalties of
several phrases add up, and the score never goes below 1. Each hit is named in Cons. An empty or
missing list switches this off. `crek-score.mjs` does it when given the text (`text` or
`text_file`); a phrase the posting words differently is not a hit — the list is the user's, and
only the user changes it.
