// SPDX-License-Identifier: GPL-3.0-only
// crek-landing: an expired posting that redirects to the board's home page, a list, a search, the
// company's page or an error page is not the posting; an http→https hop, a canonical URL of the same
// posting or an aggregator handing over to the employer's page is. Invented URLs on public boards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redirectOf, landingOf, landingText } from '../assets/crek-landing.mjs';
import { canonicalUrl } from '../assets/crek-refs.mjs';

const UUID = '01000000-aaaa-bbbb-cccc-08df00000001';
const TP = `https://theprotocol.it/szczegoly/praca/senior-go-engineer-warszawa,oferta,${UUID}`;
const of = (wanted, final) => redirectOf(wanted, final, { canonical: canonicalUrl });

test('the same posting: scheme, www, trailing slash, query; a canonical path that keeps the id', () => {
  assert.equal(of('http://example-board.test/jobs/1234-go-engineer', 'https://www.example-board.test/jobs/1234-go-engineer/?utm_source=x'), null);
  assert.equal(of(TP, `https://theprotocol.it/praca/senior-go-engineer-warszawa,oferta,${UUID}?s=-123456`), null);
  assert.equal(of('https://apply.workable.com/j/A0B1C2D3E4', 'https://apply.workable.com/northwind/j/A0B1C2D3E4'), null);
  assert.equal(of('https://careers.example.test/pl/pl/job/34559/x', 'https://careers.example.test/pl/pl/job/34559/Senior-Go-Engineer'), null);
  assert.equal(of('https://jobs.example.test/jobs?gh_jid=8123456', 'https://jobs.example.test/jobs/engineering/poland/go-engineer-8123456'), null);
});

test('another page that looks like one posting: a short link, an aggregator → the employer — kept with a warning', () => {
  const r = of('https://short.test/abc123x', 'https://job-boards.greenhouse.io/northwind/jobs/6200000001?gh_src=abc123x');
  assert.equal(r.ok, true);
  assert.match(r.warning, /check it is the same posting/);
  assert.equal(of('https://solid.jobs/o/qwerty12/fb02', 'https://solid.jobs/offer/38000/northwind-senior-go-engineer').ok, true);
});

test('redirected away from the posting: home page, list, search, a page above, an error page, an unrelated page', () => {
  const cases = [
    [TP, 'https://theprotocol.it/', 'the home page'],
    ['https://weworkremotely.com/remote-jobs/northwind-senior-go-engineer', 'https://weworkremotely.com/', 'the home page'],
    ['https://northwind.breezy.hr/p/fec0000000a1-go-engineer/apply', 'https://northwind.breezy.hr/', 'the home page'],
    ['https://example-board.test/en/jobs/1234-go', 'https://example-board.test/en-us', 'the home page'],
    ['https://himalayas.app/companies/northwind/jobs/senior-go-engineer', 'https://himalayas.app/jobs', 'a list of offers'],
    ['https://arc.dev/remote-jobs/j/senior-go-engineer-abc12345xy', 'https://arc.dev/remote-jobs', 'a list of offers'],
    ['https://www.workingnomads.com/job/go/1990001/', 'https://www.workingnomads.com/remote-development-jobs', 'a list of offers'],
    ['https://example-board.test/offer/991234', 'https://example-board.test/search?q=go', 'a search page'],
    ['https://job-boards.greenhouse.io/northwind/jobs/8000000001', 'https://job-boards.greenhouse.io/northwind?error=true', 'an error / not-found page'],
    ['https://apply.workable.com/northwind/j/A0B1C2D3E4/apply/', 'https://apply.workable.com/northwind/?not_found=true', 'an error / not-found page'],
    ['https://solid.jobs/offer/40024/northwind-go', 'https://solid.jobs/offer-not-found/40024/northwind', 'an error / not-found page'],
    ['https://careers.example.test/careers/job/', 'https://careers.example.test/careers/', 'a list of offers'],
    ['https://job-boards.greenhouse.io/northwind/jobs/8000000001', 'https://job-boards.greenhouse.io/northwind', 'a page above the posting (the company or the list)'],
    ['https://www.workingnomads.com/job/go/1990002/', 'https://lemon.example/for-developers/?utm_source=x', 'another page, nothing of the posting in its address'],
    ['https://arc.dev/remote-jobs/details/security-reviewer-px4sn2ados', 'https://arc.dev/remote-jobs/security', 'another page, nothing of the posting in its address'],
  ];
  for (const [wanted, final, what] of cases) {
    const r = of(wanted, final);
    assert.equal(r?.ok, false, `${wanted} → ${final}`);
    assert.equal(r.what, what, final);
    assert.match(r.reason, /the posting is probably closed/);
    assert.ok(r.reason.includes(new URL(final).href), 'the final URL is the proof');
  }
});

test('one URL alone (a tab without its row): home, list and error pages; a posting address passes', () => {
  assert.equal(landingOf('https://theprotocol.it/').what, 'the home page');
  assert.equal(landingOf('https://himalayas.app/jobs').what, 'a list of offers');
  assert.equal(landingOf('https://example-board.test/pl/404').what, 'an error / not-found page');
  for (const ok of [TP, 'https://www.linkedin.com/jobs/view/4000000001/', 'https://www.linkedin.com/jobs/search/?currentJobId=4000000001',
    'https://pl.indeed.com/viewjob?jk=0123abcd4567ef89', 'https://careers.example.test/jobs/2614/job', 'https://nofluffjobs.com/pl/job/cloud-architect-tailspin-toys-remote']) {
    assert.equal(landingOf(ok), null, ok);
  }
  const r = redirectOf([], 'https://theprotocol.it/');
  assert.equal(r.ok, false);
  assert.match(r.reason, /not one posting/);
});

test('the text of a home page or list: two of its phrases; a posting mentioning one is fine', () => {
  assert.ok(landingText('**Dodaj ogłoszenie**\n\n## Znajdź pracę w branży IT\n\n**Najpopularniejsze specjalizacje:**\n\nbackend\ndevOps'));
  assert.ok(landingText('**43,726 jobs posted**\n\n## The largest job board for remote jobs\n\n**Post a job for $299**'));
  assert.equal(landingText('## Senior Go Engineer\n\nWe hire top talent and pay well. Apply below.'), null);
});
