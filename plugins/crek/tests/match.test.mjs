// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  sameTitle, likelySamePosting, companyName, matchCandidates, resultsJson, setLanguage, rateUnchanged,
  BODY, TEMPLATE_REF_TITLES, _plainShingles, sameClient,
} from '../assets/crek-match.mjs';
import { shingles, toPlain } from '../assets/crek-posting-format.mjs';

setLanguage('en');

test('sameTitle ignores case, gender suffixes and a trailing tech list', () => {
  assert.ok(sameTitle('Senior DevOps Engineer (m/f/d)', 'senior devops engineer'));
  assert.ok(sameTitle('Senior DevOps Engineer — AWS, Kubernetes', 'Senior DevOps Engineer'));
  assert.ok(sameTitle('Senior DevOps Engineer | Remote', 'Senior DevOps Engineer (k/m)'));
  assert.ok(sameTitle('Inżynier DevOps', 'Inzynier DevOps'));
});

test('sameTitle: containment needs two words, different roles differ', () => {
  assert.ok(sameTitle('Lead Platform Engineer', 'Platform Engineer'));
  assert.ok(!sameTitle('Platform Engineer', 'Data Engineer'));
  assert.ok(!sameTitle('Engineer', 'Senior Engineer')); // one word is not enough
  assert.ok(!sameTitle('', 'Platform Engineer'));
});

test('companyName drops legal forms and placeholders', () => {
  assert.equal(companyName('Initech Sp. z o.o.'), 'initech');
  assert.equal(companyName('Klient nieujawniony'), null);
});

test('likelySamePosting: same agency + title, then the rate decides', () => {
  const job = { agency: 'Initech', title: 'Platform Engineer', salary_min_hour: 140, salary_max_hour: 170 };
  assert.equal(likelySamePosting({ agency: 'Initech S.A.', title: 'Platform Engineer (m/f)', salary: { min: 150, max: 180, unit: 'hour' } }, job), 'overlap');
  assert.equal(likelySamePosting({ agency: 'Initech', title: 'Platform Engineer' }, job), 'missing');
  assert.equal(likelySamePosting({ agency: 'Initech', title: 'Platform Engineer', salary: { min: 40000, max: 45000, unit: 'month' } }, job), null);
  assert.equal(likelySamePosting({ agency: 'Globex', title: 'Platform Engineer' }, job), null);
});

const JOBS = [
  { id: 1, title: 'Build and Release Engineer', agency: 'Northwind Consulting', status: 'applied',
    description: 'analysis\nREF: JOB-7K2QX', source_url: 'https://www.pracuj.pl/praca/x,oferta,1004000001', found_at: '2026-10-22 10:00:00' },
  { id: 2, title: 'Data Engineer', agency: 'Globex', status: 'skipped', source_url: 'https://justjoin.it/job-offer/globex-data', found_at: '2026-10-25 10:00:00' },
  { id: 3, title: 'Platform Engineer', agency: 'Initech', status: 'new', found_at: '2026-10-26 10:00:00' },
  { id: 4, title: 'Platform Engineer', agency: 'Initech', status: 'duplicate', duplicate_of_id: 3, found_at: '2026-10-27 10:00:00' },
];

test('matchCandidates: a shared reference number is a hard hit', () => {
  const m = matchCandidates([{ title: 'Release Engineer', agency: 'Northwind', ref: 'JOB-7K2QX' }], JOBS);
  const [first] = resultsJson(m)[0].matches;
  assert.equal(first.id, 1);
  assert.equal(first.exact, true);
  assert.deepEqual(first.shared_refs, ['JOB-7K2QX']);
});

test('matchCandidates: same URL on a skipped row is marked previously_skipped', () => {
  const [r] = resultsJson(matchCandidates([{ title: 'Data Engineer', url: 'https://justjoin.it/job-offer/globex-data?utm_source=x' }], JOBS));
  const hit = r.matches.find((x) => x.id === 2);
  assert.equal(hit.exact, true);
  assert.equal(hit.previously_skipped, true);
});

test('matchCandidates: a duplicate row points at its root; own row is skipped', () => {
  const [r] = resultsJson(matchCandidates([{ id: 3, title: 'Platform Engineer', agency: 'Initech' }], JOBS));
  assert.ok(!r.matches.some((x) => x.id === 3));
  const dup = r.matches.find((x) => x.id === 4);
  assert.equal(dup.root_id, 3);
  assert.equal(dup.likely_same_posting, true);
});

// Fictional ids and companies only.
const FORM = 'https://system.erecruiter.pl/FormTemplates/RecruitmentForm.aspx';
const URL_JOBS = [
  { id: 10, title: 'Site Reliability Engineer', agency: 'Contoso', status: 'applied',
    source_url: 'https://justjoin.it/job-offer/contoso-sre', apply_url: `${FORM}?WebID=0a1b2c3d4e5f60718293a4b5c6d7e8f9`, found_at: '2026-10-01 10:00:00' },
  { id: 11, title: 'Cloud Engineer', agency: 'Fabrikam', status: 'applied',
    source_url: 'https://justjoin.it/job-offer/fabrikam-cloud', apply_url: `${FORM}?WebID=11112222333344445555666677778888`, found_at: '2026-10-02 10:00:00' },
  { id: 12, title: 'Platform Engineer', agency: 'Tailspin', status: 'applied',
    source_url: 'https://job-boards.greenhouse.io/embed/job_app?for=tailspin&token=7700001', found_at: '2026-10-03 10:00:00' },
  { id: 13, title: 'DevOps Engineer', agency: 'Wingtip', status: 'applied',
    source_url: 'https://www.linkedin.com/jobs/view/4100000001/?trk=public_jobs', found_at: '2026-10-04 10:00:00' },
  { id: 14, title: 'Data Engineer', agency: 'Litware', status: 'applied', source_url: FORM, found_at: '2026-10-05 10:00:00' },
  { id: 15, title: 'Backend Engineer', agency: 'Proseware', status: 'applied',
    source_url: 'https://careers.example.org/apply', found_at: '2026-10-06 10:00:00' },
];
const hitsFor = (cand) => resultsJson(matchCandidates([cand], URL_JOBS))[0].matches;

test('eRecruiter: a different WebID (another company) is not a duplicate', () => {
  const hits = hitsFor({ title: 'DevOps Engineer', agency: 'Adatum', apply_url: `${FORM}?WebID=99990000aaaabbbbccccddddeeeeffff` });
  assert.ok(!hits.some((x) => x.exact), JSON.stringify(hits.filter((x) => x.exact).map((x) => x.id)));
  assert.ok(!hits.some((x) => x.url_suspect && x.id !== 14));
});

test('eRecruiter: the same WebID is a duplicate', () => {
  const hits = hitsFor({ title: 'SRE', url: `${FORM}?utm_source=jj&WebID=0a1b2c3d4e5f60718293a4b5c6d7e8f9` });
  const hit = hits.find((x) => x.id === 10);
  assert.equal(hit.exact, true);
  assert.ok(!hits.some((x) => x.exact && x.id !== 10));
});

test('Greenhouse embed: a different token is not a duplicate', () => {
  const hits = hitsFor({ title: 'Platform Engineer', agency: 'Tailspin', url: 'https://job-boards.greenhouse.io/embed/job_app?for=tailspin&token=7700002' });
  assert.ok(!hits.some((x) => x.exact));
});

test('the same link with different utm / trk parameters is a duplicate', () => {
  const hits = hitsFor({ title: 'DevOps Engineer', url: 'https://pl.linkedin.com/jobs/view/devops-engineer-at-wingtip-4100000001?refId=abc&trackingId=xyz&utm_campaign=z' });
  assert.equal(hits.find((x) => x.id === 13).exact, true);
  const jj = hitsFor({ title: 'Cloud Engineer', url: 'https://justjoin.it/job-offer/fabrikam-cloud?utm_source=newsletter&utm_medium=email' });
  assert.equal(jj.find((x) => x.id === 11).exact, true);
});

test('the same form, different companies, no posting id: at most a suspicion', () => {
  const hits = hitsFor({ title: 'Analytics Engineer', agency: 'Northwind', url: FORM });
  const hit = hits.find((x) => x.id === 14);
  assert.equal(hit.exact, false);
  assert.equal(hit.url_suspect, true);
  // the same, without a company on the candidate: the missing posting id alone keeps it a suspicion
  const bare = hitsFor({ title: 'Analytics Engineer', url: `${FORM}?utm_source=x` }).find((x) => x.id === 14);
  assert.equal(bare.exact, false);
  assert.equal(bare.url_suspect, true);
});

test('the same URL under two different companies is a suspicion, not a duplicate', () => {
  const hits = hitsFor({ title: 'Backend Engineer', agency: 'Adatum', url: 'https://careers.example.org/apply?utm_source=x' });
  const hit = hits.find((x) => x.id === 15);
  assert.equal(hit.exact, false);
  assert.equal(hit.url_suspect, true);
  assert.match(hit.url_reason, /different company/);
  // same company (or none named on one side): the same URL stays a duplicate
  assert.equal(hitsFor({ title: 'Backend Engineer', agency: 'Proseware Sp. z o.o.', url: 'https://careers.example.org/apply' })
    .find((x) => x.id === 15).exact, true);
  assert.equal(hitsFor({ title: 'Backend Engineer', url: 'https://careers.example.org/apply' }).find((x) => x.id === 15).exact, true);
});

// nofluffjobs gives every city or region of one posting a URL of its own. Fictional slugs, companies
// and references only.
const NFJ = 'https://nofluffjobs.com/pl/job/';
const NFJ_JOBS = [
  { id: 20, title: 'Mid/Senior DevOps', agency: 'Contoso', status: 'applied',
    source_url: `${NFJ}mid-senior-devops-contoso-remote`, found_at: '2026-10-10 10:00:00' },
  { id: 21, title: 'DevOps Engineer', agency: 'Tailspin Group', status: 'declined',
    source_url: `${NFJ}devops-engineer-tailspin-group-gdansk-9`, description: 'analysis\nREF: nofluffjobs:ZKWPTRMB',
    found_at: '2026-10-11 10:00:00' },
  { id: 22, title: 'DevOps Engineer', agency: 'Tailspin Group', status: 'new',
    source_url: `${NFJ}devops-engineer-tailspin-group-remote-3`, description: 'REF: nofluffjobs:QX7KD2PA',
    found_at: '2026-10-12 10:00:00' },
];
const nfjHits = (cand) => resultsJson(matchCandidates([cand], NFJ_JOBS))[0].matches;

test('nofluffjobs: another city page of the same posting is flagged, not a duplicate', () => {
  const hit = nfjHits({ title: 'Mid/Senior DevOps', agency: 'Contoso', url: `${NFJ}mid-senior-devops-contoso-warszawa` })
    .find((x) => x.id === 20);
  assert.equal(hit.exact, false);
  assert.equal(hit.other_place, 'warszawa / remote');
  assert.match(hit.reasons[0], /nofluffjobs page of another city/);
});

test('nofluffjobs: the posting reference (kind nofluffjobs, no digit needed) is a hard hit', () => {
  const hits = nfjHits({ title: 'DevOps Engineer', agency: 'Tailspin Group', url: `${NFJ}devops-engineer-tailspin-group-gdynia-7`,
    ref: 'nofluffjobs:ZKWPTRMB' });
  const hit = hits.find((x) => x.id === 21);
  assert.equal(hit.exact, true);
  assert.deepEqual(hit.shared_refs, ['nofluffjobs:ZKWPTRMB']);
  assert.match(hit.reasons.join('; '), /same posting number nofluffjobs:ZKWPTRMB/);
  // the other Tailspin posting with the same title has another reference: not a duplicate
  assert.equal(hits.find((x) => x.id === 22).exact, false);
});

test('nofluffjobs: the reference read from the og:image URL in the body counts too', () => {
  const hit = nfjHits({ title: 'DevOps Engineer', agency: 'Tailspin Group', url: `${NFJ}devops-engineer-tailspin-group-krakow`,
    text: 'og:image https://nofluffjobs.com/pl/thumbnail-image/posting/QX7KD2PA' }).find((x) => x.id === 22);
  assert.equal(hit.exact, true);
});

test('urls: the other addresses of a posting (its other NFJ city pages) are compared like url', () => {
  const hit = nfjHits({ title: 'Mid/Senior DevOps', agency: 'Contoso', url: `${NFJ}mid-senior-devops-contoso-warszawa`,
    urls: [`${NFJ}mid-senior-devops-contoso-lower-silesian`, `https://nofluffjobs.com/job/mid-senior-devops-contoso-remote`] })
    .find((x) => x.id === 20);
  assert.equal(hit.exact, true);
  assert.equal(hit.other_place, null);
});

test('nofluffjobs: the same title at another company is not another city page', () => {
  const hits = nfjHits({ title: 'Mid/Senior DevOps', agency: 'Fabrikam', url: `${NFJ}mid-senior-devops-fabrikam-warszawa` });
  assert.ok(!hits.some((x) => x.other_place || x.exact));
});

// ---------------------------------------------------------------- posting text (1.13)
// Invented companies, numbers and texts only. The reason texts come from i18n.json; until its
// 1.13 keys are merged the translator prints the key, so reasons are asserted by key OR text.

const VOCAB = ('cluster deploy pipeline service network storage observability gateway release incident '
  + 'terraform kubernetes helm ansible python golang linux kafka postgres redis grafana prometheus '
  + 'migration audit compliance latency throughput capacity rollout canary backup restore failover '
  + 'mentor review design document automate integrate secure monitor scale tune patch upgrade '
  + 'retail bank insurer logistics telecom energy media health travel airline factory warehouse '
  + 'team squad tribe chapter guild roadmap backlog sprint quarter budget vendor partner customer '
  + 'remote hybrid office contract permanent senior lead principal staff junior english polish '
  + 'daily weekly monthly reliable resilient modern legacy hosted managed private public hybridcloud').split(' ');

/** Deterministic prose: n words drawn from VOCAB by a seeded generator — different seeds share no
 *  5-word sequence (in practice). */
function prose(seed, n = 120) {
  let x = seed * 2654435761 >>> 0;
  const out = [];
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    out.push(VOCAB[x % VOCAB.length]);
  }
  return out.join(' ');
}
const PRIVACY = `Privacy notice: the controller of your personal data is the recruiting company; ${prose(9001, 60)}.`;
const BOARD_FOOTER = `Posted via the job board; ${prose(9002, 30)}.`;
const reasonsOf = (hit) => hit.reasons.join('; ');

test('the fast shingles equal crek-posting-format shingles() on the plain form', () => {
  const samples = [
    `## Wymagania\n- **Kubernetes** i *Terraform*\n- Inżynier ds. chmury | zdalnie\n\n${prose(1, 50)}`,
    'Krótki tekst', '', `C* and a*b, 5 * 3 🚀 emoji ${prose(2, 30)}`, `1. one\n2. two\n${prose(3, 8)}`,
  ];
  for (const text of samples) {
    const expected = [...shingles(text)].sort((a, b) => a - b);
    assert.deepEqual([..._plainShingles(toPlain(text))], expected, text.slice(0, 40));
  }
});

test('posting_text: a number only in the archive copy is a hard hit, formatted or plain', () => {
  const copy = `## About the role\n${prose(10)}\n\n**Nr oferty:** KX-4471-B\n\n${prose(11)}`;
  const jobs = [{ id: 30, title: 'Integration Engineer', agency: 'Litware', status: 'applied', posting_text: copy,
    found_at: '2026-10-01 10:00:00' }];
  // the candidate's text is a short excerpt (refs only), in plain form against the formatted copy
  const [r] = resultsJson(matchCandidates([{ title: 'Middleware Specialist', text: 'Nr oferty: KX-4471-B' }], jobs));
  const hit = r.matches.find((x) => x.id === 30);
  assert.equal(hit.exact, true);
  assert.deepEqual(hit.shared_refs, ['KX-4471-B']);
  // and the other way round: a formatted candidate text, a plain archive copy
  const plainJobs = [{ ...jobs[0], posting_text: toPlain(copy) }];
  const [r2] = resultsJson(matchCandidates([{ title: 'Middleware Specialist', text: '**Nr oferty:** KX-4471-B' }], plainJobs));
  assert.equal(r2.matches.find((x) => x.id === 30).exact, true);
  // `**Job no.:** JOB-7K2QX` and `Job no.: JOB-7K2QX` are the same evidence
  const jobRow = [{ id: 31, title: 'Release Manager', status: 'new', posting_text: `**Job no.:** JOB-7K2QX\n${prose(12)}` }];
  const [r3] = resultsJson(matchCandidates([{ title: 'Build Engineer', text: 'Job no.: JOB-7K2QX' }], jobRow));
  assert.equal(r3.matches[0].exact, true);
});

test('posting_text: a number in the copies of more than K rows of different roles is a footer (barrier)', () => {
  const footer = 'Northwind Staffing, agency registry reference number: AGY-55017.';
  const roles = ['Data Engineer', 'QA Analyst', 'Scrum Master', 'Java Developer', 'Network Administrator'];
  assert.ok(roles.length > TEMPLATE_REF_TITLES);
  const jobs = roles.map((title, i) => ({ id: 40 + i, title, agency: 'Northwind Staffing', status: 'applied',
    posting_text: `${prose(20 + i)}\n\n${footer}` }));
  const cand = { title: 'Cloud Engineer', agency: 'Northwind Staffing', text: `${prose(30)}\n\n${footer}` };
  const [r] = resultsJson(matchCandidates([cand], jobs));
  assert.ok(!r.matches.some((x) => x.exact), JSON.stringify(r.matches.map((x) => [x.id, x.exact])));
  const hit = r.matches.find((x) => x.id === 40);
  assert.deepEqual(hit.template_refs, ['AGY-55017']);
  assert.match(reasonsOf(hit), /match\.ref_template|agency or board footer/);
  // the same number in a REF: line (the row's own evidence) is still a hard hit
  const withRef = [...jobs, { id: 49, title: 'Cloud Engineer', status: 'new', description: 'REF: AGY-55017' }];
  const [r2] = resultsJson(matchCandidates([cand], withRef));
  assert.equal(r2.matches.find((x) => x.id === 49).exact, true);
});

test('body similarity: formatted and plain copies are the same text', () => {
  const formatted = `## Contoso — Platform team\n\n**Contoso** is a *retail bank*.\n\n## Requirements\n- ${prose(50, 40)}\n- ${prose(51, 40)}\n\n`
    + `| Rate | 150–180 PLN/h |\n\n${prose(52, 60)}`;
  const jobs = [
    { id: 60, title: 'Platform Engineer', agency: 'Initech', status: 'new', posting_text: formatted },
    ...[61, 62, 63].map((id) => ({ id, title: `Other role ${id}`, status: 'new', posting_text: prose(id) })),
  ];
  const run = (text) => resultsJson(matchCandidates([{ title: 'Kubernetes Specialist', agency: 'Tailspin', text }], jobs))[0];
  const plain = run(toPlain(formatted)).matches.find((x) => x.id === 60);
  const fmt = run(formatted).matches.find((x) => x.id === 60);
  assert.ok(plain.body_similarity >= 0.99, String(plain.body_similarity));
  assert.equal(plain.body_similarity, fmt.body_similarity);
  assert.equal(plain.score, fmt.score);
  assert.equal(plain.same_text, true);
  assert.equal(plain.same_body, true);
  assert.equal(plain.exact, false); // the same text alone is never a duplicate
  assert.match(reasonsOf(plain), /match\.same_body|same posting text/);
});

test('body similarity: a shared privacy clause and board footer alone are no same_body', () => {
  const jobs = Array.from({ length: 6 }, (_, i) => ({ id: 70 + i, title: `Role ${i}`, agency: 'Litware', status: 'applied',
    posting_text: `${prose(100 + i, 80)}\n\n${PRIVACY}\n${BOARD_FOOTER}` }));
  const [r] = resultsJson(matchCandidates([{ title: 'Unrelated Role', text: `${prose(200, 80)}\n\n${PRIVACY}\n${BOARD_FOOTER}` }], jobs));
  for (const m of r.matches) assert.equal(m.same_body, false, `#${m.id} ${m.body_similarity}`);
  // without the barrier the clause alone would be ~half of the text
  assert.ok(!r.matches.some((m) => m.body_similarity >= 0.2), JSON.stringify(r.matches.map((m) => m.body_similarity)));
});

test('body similarity: agency intro and footer around the same client text give same_body', () => {
  const client = prose(300, 260);
  const jobs = [
    { id: 80, title: 'DevOps Engineer (Kubernetes)', agency: 'Northwind Consulting', status: 'applied',
      source_url: 'https://jobs.example.com/northwind/80',
      posting_text: `Northwind Consulting is hiring for a client. ${prose(301, 20)}\n\n${client}\n\nNorthwind: ${prose(302, 20)}` },
    ...[81, 82, 83, 84].map((id) => ({ id, title: `Role ${id}`, status: 'new', posting_text: prose(id, 200) })),
  ];
  const cand = { title: 'Cloud Platform Engineer', agency: 'Tailspin Talent', url: 'https://careers.example.org/t/1',
    text: `## Tailspin Talent\nFor our client we look for ${prose(310, 20)}\n\n${client}\n\n*Tailspin* ${prose(311, 20)}` };
  const [r] = resultsJson(matchCandidates([cand], jobs));
  const hit = r.matches[0];
  assert.equal(hit.id, 80);
  assert.ok(hit.body_similarity >= BODY.sameBody, String(hit.body_similarity));
  assert.equal(hit.same_body, true);
  assert.equal(hit.exact, false);
  assert.equal(hit.same_text, false);
  assert.ok(!r.matches.slice(1).some((m) => m.same_body));
});

const URL80 = 'https://jobs.example.com/contoso/sre-7001';
const SCORED = [
  { id: 90, title: 'Site Reliability Engineer', agency: 'Contoso', status: 'new', match_score: 7, source_url: URL80,
    salary_min_hour: 150, salary_max_hour: 180, posting_text: `## SRE\n${prose(400, 150)}` },
  { id: 91, title: 'Site Reliability Engineer', agency: 'Contoso', status: 'applied', match_score: 8,
    source_url: 'https://jobs.example.com/contoso/sre-7002', posting_text: prose(401, 150) },
];

test('same URL with another posting text: not a duplicate, a separate posting', () => {
  const [r] = resultsJson(matchCandidates([{ title: 'Site Reliability Engineer', agency: 'Contoso', url: `${URL80}?utm_source=x`,
    text: prose(402, 150) }], SCORED));
  const hit = r.matches.find((x) => x.id === 90);
  assert.equal(hit.exact, false);
  assert.equal(hit.same_url_other_text, true);
  assert.equal(hit.same_text, false);
  assert.equal(hit.reuse_score, null);
  assert.match(reasonsOf(hit), /match\.same_url_other_text|another posting text/);
  // no text on the candidate: the same URL stays a duplicate (as before 1.13)
  const [bare] = resultsJson(matchCandidates([{ title: 'Site Reliability Engineer', url: URL80 }], SCORED));
  const b = bare.matches.find((x) => x.id === 90);
  assert.equal(b.exact, true);
  assert.equal(b.same_text, null);
  assert.equal(b.unchanged, null);
  // a shared reference number stays hard whatever the texts say
  const withRef = SCORED.map((j) => (j.id === 90 ? { ...j, description: 'REF: SRE-7001X' } : j));
  const [ref] = resultsJson(matchCandidates([{ title: 'SRE', url: URL80, ref: 'SRE-7001X', text: prose(403, 150) }], withRef));
  assert.equal(ref.matches.find((x) => x.id === 90).exact, true);
});

test('same URL, same text, same rate on a scored new row: unchanged, its score is reused', () => {
  const cand = { title: 'Site Reliability Engineer', agency: 'Contoso', url: URL80,
    text: toPlain(SCORED[0].posting_text), salary: { min: 150, max: 180, unit: 'hour' } };
  const [r] = resultsJson(matchCandidates([cand], SCORED));
  const hit = r.matches.find((x) => x.id === 90);
  assert.equal(hit.exact, true);
  assert.equal(hit.same_text, true);
  assert.equal(hit.unchanged, true);
  assert.equal(hit.reuse_score, 7);
  assert.match(reasonsOf(hit), /match\.unchanged_reuse_score|score 7 from the pipeline/);
  // another rate: changed, read it again
  const [moved] = resultsJson(matchCandidates([{ ...cand, salary: { min: 160, max: 190, unit: 'hour' } }], SCORED));
  const m = moved.matches.find((x) => x.id === 90);
  assert.equal(m.unchanged, false);
  assert.equal(m.reuse_score, null);
  assert.match(reasonsOf(m), /match\.changed_rate|rate changed/);
});

test('rateUnchanged: both missing is unchanged, one missing is a change, units compared sensibly', () => {
  assert.equal(rateUnchanged(undefined, {}), true);
  assert.equal(rateUnchanged({ min: 150, max: 180, unit: 'hour' }, {}), false);
  assert.equal(rateUnchanged(undefined, { salary_min_hour: 150 }), false);
  assert.equal(rateUnchanged({ min: 24000, max: 30000, unit: 'month' }, { salary_min_month: 24000, salary_max_month: 30000 }), true);
  assert.equal(rateUnchanged({ min: 24000, max: 30000, unit: 'month' }, { salary_min_hour: 143, salary_max_hour: 179 }), true);
  assert.equal(rateUnchanged({ min: 24000, max: 30000, unit: 'month' }, { salary_min_hour: 160, salary_max_hour: 179 }), false);
});

test('candidate text from text_file (capture JSON or .txt) and from its own row (id)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crek-test-match-'));
  try {
    const client = prose(500, 200);
    const jobs = [
      { id: 100, title: 'Integration Architect', agency: 'Litware', status: 'applied', posting_text: client },
      { id: 101, title: 'Solution Architect', agency: 'Initech', status: 'new', posting_text: `**Initech** ${client}` },
      ...[102, 103, 104].map((id) => ({ id, title: `Role ${id}`, status: 'new', posting_text: prose(id, 200) })),
    ];
    const json = join(dir, 'abc.json');
    writeFileSync(json, JSON.stringify({ url: 'https://jobs.example.net/p/1', canonical_url: 'https://jobs.example.net/p/1',
      urls: [], title: 'Architect', captured_at: '2026-11-21T10:00:00Z', method: 'selector', selector: '#job', chars: client.length,
      truncated: false, key: null, text: `## Architect\n${client}\nJob no.: JOB-9TQ2W` }));
    const txt = join(dir, 'copy.txt');
    writeFileSync(txt, client);
    const [a, b, c] = resultsJson(matchCandidates([
      { title: 'Architect', text_file: json },
      { title: 'Architect', text_file: txt },
      { id: 101, title: 'Solution Architect' }, // no text: the row's posting_text
    ], jobs));
    assert.equal(a.candidate_text.source, 'text_file');
    assert.ok(a.candidate_refs.includes('JOB-9TQ2W'));
    assert.equal(a.matches.find((x) => x.id === 100).same_body, true);
    assert.equal(b.candidate_text.source, 'text_file');
    assert.equal(b.matches.find((x) => x.id === 100).same_text, true);
    assert.equal(c.candidate_text.source, 'row');
    assert.ok(!c.matches.some((x) => x.id === 101)); // never matched against itself
    assert.equal(c.matches.find((x) => x.id === 100).same_body, true);
    assert.throws(() => matchCandidates([{ title: 'x', text_file: join(dir, 'missing.json') }], jobs), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: an unreadable text_file is a usage error (exit 2) before the pipeline is opened', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crek-test-match-cli-'));
  try {
    const cfg = join(dir, 'crek.config.json');
    writeFileSync(cfg, JSON.stringify({ version: 2, db: { backend: 'sqlite', path_or_url: 'none.db' } }));
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../assets/crek-match.mjs', import.meta.url)), '--config', cfg],
      { input: JSON.stringify([{ title: 'X', text_file: join(dir, 'gone.json') }]), encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /cannot read text_file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('performance: 3000 rows with 8 KB copies, 20 candidates with texts and refs, well under 20 s (about 4 s on an idle machine; the margin is for a loaded one running the suite in parallel)', () => {
  const jobs = Array.from({ length: 3000 }, (_, i) => ({
    id: i + 1, title: `${VOCAB[i % VOCAB.length]} engineer ${i % 50}`, agency: `Agency ${i % 40}`, status: 'new',
    source_url: `https://jobs.example.com/p/${i + 1}`,
    posting_text: `## Role ${i}\n**Ref. no.:** PX-${100000 + i}\n${prose(1000 + i, 1150)}\n\n${PRIVACY}`,
  }));
  assert.ok(jobs[0].posting_text.length > 8000, String(jobs[0].posting_text.length));
  const cands = Array.from({ length: 20 }, (_, i) => ({ title: `Candidate ${i}`, ref: `PX-${100000 + i * 7}`,
    text: i % 2 ? toPlain(jobs[i * 7].posting_text) : prose(90000 + i, 1150) }));
  const t0 = performance.now();
  const out = resultsJson(matchCandidates(cands, jobs));
  const ms = performance.now() - t0;
  assert.ok(ms < 20000, `${ms.toFixed(0)} ms`);
  assert.equal(out[1].matches[0].id, 8);
  assert.equal(out[1].matches[0].exact, true);
  assert.equal(out[1].matches[0].same_body, true);
});

// ---------------------------------------------------------------- the same URL, an edited text (21.11)

test('same URL, an almost identical text and the same company: the same posting after an edit (hard hit)', () => {
  const base = prose(400, 150);
  const edited = `${base.split(' ').slice(0, -2).join(' ')} edited line`; // a couple of words changed at the end
  const [r] = resultsJson(matchCandidates([{ title: 'Site Reliability Engineer', agency: 'Contoso', url: URL80,
    salary: { min: 150, max: 180, unit: 'hour' }, text: `## SRE\n${edited}` }], SCORED));
  const hit = r.matches.find((x) => x.id === 90);
  assert.ok(hit.body_similarity >= BODY.samePosting, String(hit.body_similarity));
  assert.equal(hit.same_text, true, 'never exact equality: 95% or more is the same text');
  assert.equal(hit.unchanged, true);
  assert.equal(hit.reuse_score, 7, 'C6: an edited but unchanged posting keeps its score');
  assert.equal(hit.exact, true);
  assert.equal(hit.same_url_edited, true);
  assert.equal(hit.same_url_other_text, false);
  assert.match(reasonsOf(hit), /match\.same_url_edited|the same posting/);
});

test('same URL, a changed text between the thresholds: unsure — ! for the user, never a duplicate', () => {
  const base = prose(400, 150).split(' ');
  // replace a few words: containment lands between sameBody and samePosting
  const changed = base.map((w, i) => (i % 40 === 5 ? `zz${i}` : w)).join(' ');
  const [r] = resultsJson(matchCandidates([{ title: 'Site Reliability Engineer', agency: 'Contoso', url: URL80,
    text: `## SRE\n${changed}` }], SCORED));
  const hit = r.matches.find((x) => x.id === 90);
  assert.ok(hit.body_similarity >= BODY.sameBody && hit.body_similarity < BODY.samePosting, String(hit.body_similarity));
  assert.equal(hit.exact, false);
  assert.equal(hit.same_url_unsure, true);
  assert.equal(hit.same_url_other_text, false);
  assert.equal(hit.url_suspect, true);
});

test('same URL, another agency: the same posting only with a sign of one client; otherwise ! as before', () => {
  const text = prose(400, 150);
  const rows = [{ id: 95, title: 'Site Reliability Engineer', agency: 'Northwind Consulting', hiring_company: 'Litware',
    status: 'new', source_url: URL80, posting_text: `For our client Litware: ${text}` }];
  // the candidate's text names the row's hiring company: one client behind two intermediaries
  const [same] = resultsJson(matchCandidates([{ title: 'Site Reliability Engineer', agency: 'Tailspin Talent',
    url: URL80, text: `For our client Litware: ${text}` }], rows));
  assert.equal(same.matches[0].exact, true);
  assert.equal(same.matches[0].same_url_edited, true);
  assert.match(reasonsOf(same.matches[0]), /match\.same_url_same_client|same client/);
  // the same text, no sign of the client on the candidate's side: a suspicion for the user
  const [none] = resultsJson(matchCandidates([{ title: 'Site Reliability Engineer', agency: 'Tailspin Talent',
    url: URL80, text }], rows));
  assert.equal(none.matches[0].exact, false);
  assert.equal(none.matches[0].url_suspect, true);
  assert.equal(sameClient({ agency: 'Tailspin Talent', _text: { info: { plain: 'We recruit for Litware in Poznań' } } },
    { agency: 'Northwind Consulting', hiring_company: 'Litware' }), true);
  assert.equal(sameClient({ agency: 'Tailspin Talent' }, { agency: 'Northwind Consulting', hiring_company: 'Litware' }), false);
});

test('four rows with the same text (reposts) do not turn that text into boilerplate', () => {
  const text = prose(500, 150);
  const rows = [1, 2, 3, 4].map((i) => ({ id: 600 + i, title: 'Site Reliability Engineer', agency: 'Contoso', status: i === 4 ? 'skipped' : 'new',
    source_url: `https://jobs.example.com/contoso/sre-${i}`, posting_text: text }));
  rows.push(...[5, 6, 7, 8, 9].map((i) => ({ id: 600 + i, title: `Other role ${i}`, status: 'new', posting_text: prose(600 + i, 150) })));
  const [r] = resultsJson(matchCandidates([{ title: 'SRE', agency: 'Tailspin Talent', url: 'https://other.example.org/x', text }], rows));
  const hit = r.matches.find((m) => m.id === 601);
  assert.ok(hit.body_similarity > 0.95, String(hit.body_similarity));
  assert.equal(hit.same_body, true);
  // the same URL, one word changed: still the same posting (not "another text")
  const one = text.split(' ').map((w, i) => (i === 70 ? 'typo' : w)).join(' ');
  const [u] = resultsJson(matchCandidates([{ title: 'Site Reliability Engineer', agency: 'Contoso', url: 'https://jobs.example.com/contoso/sre-1', text: one }], rows));
  const h = u.matches.find((m) => m.id === 601);
  assert.equal(h.exact, true);
  assert.equal(h.same_url_other_text, false);
});

test('an ALSO: line in notes (the comparer said yes) makes that URL a hard hit next time; a row without a copy says so', () => {
  const rows = [{ id: 700, title: 'Data Engineer', agency: 'Contoso', status: 'new', match_score: 6, source_url: 'https://jobs.example.com/a/1',
    notes: '20.11.2026: ALSO: https://boards.example.org/offer/77' }];
  const [r] = resultsJson(matchCandidates([{ title: 'Data Engineer (m/f/d)', agency: 'Contoso', url: 'https://boards.example.org/offer/77?utm_source=x' }], rows));
  assert.equal(r.matches[0].exact, true);
  assert.equal(r.matches[0].via_also, true);
  // the copies read (the key is there, empty): a row from before its copy existed says so
  const loaded = [{ id: 701, title: 'Data Engineer', agency: 'Contoso', status: 'new', source_url: 'https://jobs.example.com/a/2', posting_text: null }];
  const [w] = resultsJson(matchCandidates([{ title: 'Data Engineer', agency: 'Contoso', url: 'https://jobs.example.com/a/2' }], loaded));
  assert.equal(w.matches[0].row_without_copy, true);
  assert.match(reasonsOf(w.matches[0]), /match\.row_without_copy|no copy/);
  // the copies not read (a title-level run): the script cannot tell — null, no advice
  const [n] = resultsJson(matchCandidates([{ title: 'Data Engineer', agency: 'Contoso', url: 'https://jobs.example.com/a/2' }], [{ ...loaded[0], posting_text: undefined }].map(({ posting_text: _, ...x }) => x)));
  assert.equal(n.matches[0].row_without_copy, null);
  assert.doesNotMatch(reasonsOf(n.matches[0]), /row_without_copy|no copy/);
});

// ---------------------------------------------------------------- review rounds 2 (22.11)

test('a known URL on a row with a decision (applied, declined…) is a duplicate as before — texts are compared only for new / skipped', () => {
  const rows = [{ id: 800, title: 'Platform Engineer', agency: 'Contoso', status: 'applied', source_url: 'https://jobs.example.com/c/800', posting_text: prose(800, 150) }];
  const [r] = resultsJson(matchCandidates([{ title: 'Platform Engineer', agency: 'Contoso', url: 'https://jobs.example.com/c/800', text: prose(801, 150) }], rows));
  assert.equal(r.matches[0].exact, true);
  assert.equal(r.matches[0].same_url_other_text, false);
});

test('a section added to the text (the old text all still there) is a change: re-scored at once, the copy to be replaced', () => {
  const base = prose(810, 150);
  const rows = [{ id: 810, title: 'SRE', agency: 'Contoso', status: 'new', match_score: 8, source_url: 'https://jobs.example.com/c/810', posting_text: base }];
  const [r] = resultsJson(matchCandidates([{ title: 'SRE', agency: 'Contoso', url: 'https://jobs.example.com/c/810',
    text: `${base}\n\n## Must have\n${prose(811, 60)}` }], rows));
  const h = r.matches[0];
  assert.equal(h.same_text, false);
  assert.equal(h.unchanged, false);
  assert.equal(h.reuse_score, null);
  assert.equal(h.exact, true, 'the same posting (its row), changed');
  assert.equal(h.same_url_extended, true);
  assert.equal(h.replace_copy, true);
  assert.equal(h.same_url_unsure, false, 'never to the comparing agent');
  // the other way round (a cut text, or this copy a fragment) stays for the user
  const [c] = resultsJson(matchCandidates([{ title: 'SRE', agency: 'Contoso', url: 'https://jobs.example.com/c/810', text: base.split(' ').slice(0, 90).join(' ') }], rows));
  assert.equal(c.matches[0].same_url_unsure, true);
});

test('ALSO: through another agency: the rate decides, the texts are not compared; "see also:" in a note is no tie', () => {
  const rows = [{ id: 900, title: 'Data Engineer', agency: 'Northwind Consulting', status: 'new', match_score: 7, source_url: 'https://jobs.example.com/n/9',
    salary_min_hour: 150, salary_max_hour: 170, posting_text: prose(900, 150), notes: '22.11.2026: ALSO: https://boards.example.org/offer/9' }];
  const [r] = resultsJson(matchCandidates([{ title: 'Data Engineer', agency: 'Tailspin Talent', url: 'https://boards.example.org/offer/9',
    salary: { min: 150, max: 170, unit: 'hour' }, text: prose(901, 150) }], rows));
  assert.equal(r.matches[0].exact, true);
  assert.equal(r.matches[0].same_text, null);
  assert.equal(r.matches[0].unchanged, true);
  assert.equal(r.matches[0].reuse_score, 7);
  const see = [{ id: 901, title: 'X', status: 'new', source_url: 'https://a.example.org/1', notes: 'see also: https://boards.example.org/offer/10' }];
  const [n] = resultsJson(matchCandidates([{ title: 'Y', agency: 'Other', url: 'https://boards.example.org/offer/10' }], see));
  assert.ok(!n.matches.some((m) => m.exact));
});

test('ALSO: from another agency is a hard hit (one client, two intermediaries); any line position, a trailing full stop dropped', () => {
  const rows = [{ id: 820, title: 'Data Engineer', agency: 'Northwind Consulting', status: 'new', source_url: 'https://jobs.example.com/n/1',
    notes: '2026-11-22 the comparer said yes. ALSO: https://boards.example.org/offer/99.' }];
  const [r] = resultsJson(matchCandidates([{ title: 'Data Engineer', agency: 'Tailspin Talent', url: 'https://boards.example.org/offer/99' }], rows));
  assert.equal(r.matches[0].exact, true);
  assert.match(reasonsOf(r.matches[0]), /match\.same_url_also|ALSO/);
});

test('boilerplate is counted per text: one text under four titles is still found; one agency footer under one title is boilerplate', () => {
  const text = prose(830, 150);
  const rows = ['DevOps Engineer', 'Cloud Engineer', 'Platform Engineer', 'SRE'].map((title, i) => ({ id: 830 + i, title, agency: `Agency ${i}`, status: 'new', posting_text: text }));
  rows.push(...[5, 6, 7].map((i) => ({ id: 830 + i, title: `Other ${i}`, status: 'new', posting_text: prose(840 + i, 150) })));
  const [r] = resultsJson(matchCandidates([{ title: 'Kubernetes person', agency: 'Litware', url: 'https://x.example.org/1', text }], rows));
  assert.ok(r.matches.some((m) => m.id === 830 && m.same_body), 'the same text under other titles');
  const footer = prose(850, 130);
  const agency = [1, 2, 3, 4, 5].map((i) => ({ id: 860 + i, title: 'Java Developer', agency: 'Initech', status: 'new', posting_text: `${footer}\n${prose(870 + i, 20)}` }));
  agency.push(...[1, 2, 3].map((i) => ({ id: 880 + i, title: `Role ${i}`, status: 'new', posting_text: prose(890 + i, 150) })));
  const [f] = resultsJson(matchCandidates([{ title: 'Java Developer', agency: 'Initech', url: 'https://x.example.org/2', text: `${footer}\n${prose(899, 20)}` }], agency));
  assert.ok(!f.matches.some((m) => m.same_body), 'an agency footer alone is never "the same posting"');
});
