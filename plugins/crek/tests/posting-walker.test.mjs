// SPDX-License-Identifier: GPL-3.0-only
// crek-posting-walker: a DOM subtree as CREK posting text, and the page code that finds the posting
// (board selectors, LinkedIn by headings, JSON-LD, the heuristic). Run on a small fake DOM
// (fixtures/mini-dom.mjs) built from invented pages in fixtures/postings/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { walkPosting, pageExpression, WALKER_SOURCE, PAGE_SOURCE } from '../assets/crek-posting-walker.mjs';
import { normalizePostingText, toPlain, looksLikeHtml, postingKey } from '../assets/crek-posting-format.mjs';
import { parseHtml, getComputedStyle, pageEnv, evaluateIn } from './fixtures/mini-dom.mjs';

const walk = (html, opts = {}) => normalizePostingText(walkPosting(parseHtml(html).body, { style: getComputedStyle, ...opts }));
const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/postings/${name}.html`, import.meta.url)), 'utf8');
const BOARDS = JSON.parse(readFileSync(fileURLToPath(new URL('../assets/boards.json', import.meta.url)), 'utf8')).boards;
const postingOf = (key) => BOARDS.find((b) => b.key === key)?.posting ?? {};
const readPage = (html, url, posting = {}) => evaluateIn(pageEnv(html, url), pageExpression(posting));

test('bold and italic: tags and computed style, spaces outside the marks, never around whitespace only', () => {
  assert.equal(walk('<p>We are <strong> Contoso</strong> and <span style="font-weight:600">Fabrikam</span>.</p>'),
    'We are **Contoso** and **Fabrikam**.');
  assert.equal(walk('<p><b>Requirements: </b>Go</p>'), '**Requirements:** Go');
  assert.equal(walk('<p><em>remote</em> or <i>hybrid</i>, <span style="font-style:italic">your call</span></p>'),
    '*remote* or *hybrid*, *your call*');
  assert.equal(walk('<p>a<b> </b>b<strong>  </strong>c</p>'), 'a b c');
  assert.equal(walk('<p><b><strong>x</strong></b> y</p>'), '**x** y', 'no double nesting');
  assert.equal(walk('<p><b>a <i>b</i> c</b></p>'), '**a *b* c**');
  assert.equal(walk('<p><b style="font-weight:400">plain</b> text</p>'), 'plain text', 'computed weight wins over the tag');
  // marks close before a line break and open again after it
  assert.equal(walk('<div><b>one<br>two</b></div>'), '**one**\n**two**');
});

test('the separator rule: words of adjacent elements never glue, punctuation keeps its place', () => {
  assert.equal(walk('<div>Initech Sp. z o.o<a href="/f">O firmie</a></div>'), 'Initech Sp. z o.o O firmie');
  assert.equal(walk('<ul><li><div>Kielce</div><div>świętokrzyskie</div></li></ul>'), '- Kielce\n  świętokrzyskie');
  assert.equal(walk('<p>Rekrutujemy kandydatów<span>2 wakaty</span></p>'), 'Rekrutujemy kandydatów 2 wakaty');
  assert.equal(walk('<p>System wynagrodzeń<span>:</span> premia</p>'), 'System wynagrodzeń: premia');
  assert.equal(walk('<p>(<b>B2B</b>)</p>'), '(**B2B**)');
  assert.equal(walk('<p><span>Experience with</span> <span>.NET</span></p>'), 'Experience with .NET', 'a real space stays');
});

test('lists: "- " and "1. " with start and value, nested by two spaces, paragraphs inside an item kept together', () => {
  assert.equal(walk('<ul><li>Go<ul><li>generics</li><li>channels<ol><li>buffered</li></ol></li></ul></li><li>Rust</li></ul>'),
    '- Go\n  - generics\n  - channels\n    1. buffered\n- Rust');
  assert.equal(walk('<ol start="3"><li>three</li><li>four</li><li value="9">nine</li><li>ten</li></ol>'),
    '3. three\n4. four\n9. nine\n10. ten');
  assert.equal(walk('<ul><li><p>Kubernetes</p><p>and Helm</p></li><li></li><li>Ansible</li></ul>'),
    '- Kubernetes\n  and Helm\n- Ansible', 'no bare marker for an empty item');
  assert.equal(walk('<div role="list"><div role="listitem">AWS</div><div role="listitem">GCP</div></div>'), '- AWS\n- GCP');
  assert.equal(walk('<details open><summary style="display:list-item">More</summary><p>body</p></details>'), 'More\n\nbody', 'a summary is no list item');
});

test('headings, paragraphs and line breaks: "## ", one empty line at most', () => {
  assert.equal(walk('<h2>About <b>us</b></h2><p>Text one.<br>Line two.</p><p></p><br><br><br><p>Text three.</p><div role="heading" aria-level="3">Benefits</div><p>Fruit</p>'),
    '## About us\n\nText one.\nLine two.\n\nText three.\n\n## Benefits\n\nFruit');
  assert.equal(walk('<p>one<br><br>two</p>'), 'one\n\ntwo');
});

test('links give their text only, tables one line per row with " | "', () => {
  const t = walk('<p>Apply via <a href="https://ats.example/form/77?utm_source=x">our form</a>.</p>'
    + '<table><tr><th>Rate</th><td>100 PLN/h</td></tr><tr><td>Mode</td><td></td><td><p>remote</p></td></tr></table>');
  assert.equal(t, 'Apply via our form.\n\n**Rate** | 100 PLN/h\nMode | remote');
  assert.doesNotMatch(t, /https?:|ats\.example/);
});

test('only what is visible; page furniture and form controls are skipped', () => {
  const t = walk(`<div><p>Kept</p>
    <p style="display:none">display none</p><p style="visibility:hidden">visibility hidden</p>
    <p aria-hidden="true">aria hidden</p><p hidden>hidden attribute</p>
    <span style="position:absolute; clip:rect(0 0 0 0)">screen reader only</span>
    <script>var x = "script";</script><style>.a{}</style><noscript>noscript</noscript><template>template</template>
    <button>Apply</button><nav>menu</nav><footer>footer</footer><aside>aside</aside>
    <form><label>Name</label><input value="Jan"></form><select><option>PL</option></select><textarea>t</textarea>
    <img alt="logo"><svg><text>svg</text></svg><iframe>frame</iframe>
    <div role="dialog">cookies</div><span role="button">Show more</span>
    <details><summary>Summary shown</summary>details body</details>
    <details open><summary>Open one</summary>open body</details></div>`);
  assert.equal(t, 'Kept\n\nSummary shown\nOpen one\nopen body');
  // a form that wraps the whole page (it holds the h1) is not furniture
  assert.equal(walk('<form id="page"><h1>DevOps Engineer</h1><p>Body</p></form>'), '## DevOps Engineer\n\nBody');
});

test('exclude selectors and the skip predicate cut elements out', () => {
  const html = '<div><p>Body</p><div class="similar">Similar offers</div><div data-test="ai-section">AI</div></div>';
  assert.equal(walk(html, { exclude: ['.similar', '[data-test="ai-section"]'] }), 'Body');
  assert.equal(walk(html, { exclude: ['::bogus('] }), 'Body\n\nSimilar offers\nAI', 'a bad selector excludes nothing');
  assert.equal(walk(html, { skip: (el) => el.getAttribute('class') === 'similar' }), 'Body\n\nAI');
});

test('pre stays verbatim, white-space: pre-line keeps its line breaks', () => {
  assert.equal(walk('<p>Run:</p><pre>  kubectl get pods\n    -n prod</pre>'), 'Run:\n\n  kubectl get pods\n    -n prod');
  assert.equal(walk('<div style="white-space:pre-line">first line\n   second   line</div>'), 'first line\nsecond line');
});

test('without a style accessor (a JSON-LD description) the tags decide', () => {
  const doc = parseHtml('<p><strong>Bold</strong> <em>slanted</em></p><ul><li>a</li></ul><p style="display: none">gone</p><div>block</div>');
  assert.equal(walkPosting(doc.body, {}), '**Bold** *slanted*\n\n- a\nblock');
});

test('stats count the characters inside links', () => {
  const r = walkPosting(parseHtml('<p>abc <a href="/x">defgh</a></p>').body, { style: getComputedStyle, stats: true });
  assert.deepEqual([r.text, r.chars, r.linkChars], ['abc defgh', 8, 5]);
});

test('the page code only reads: no DOM change, no click, no focus, no navigation', () => {
  const src = WALKER_SOURCE + PAGE_SOURCE;
  assert.doesNotMatch(src, /\.(appendChild|removeChild|insertBefore|replaceChild|replaceWith|remove|click|focus|blur|scroll\w*|setAttribute|removeAttribute|cloneNode|dispatchEvent|submit|assign|replace\(\s*['"`]http)\s*\(/);
  assert.doesNotMatch(src, /\b(innerHTML|outerHTML|textContent|innerText|value|href)\s*=[^=]/);
  assert.doesNotMatch(src, /\b(fetch|XMLHttpRequest|sendBeacon|window\.open|location\.(href|assign|replace|reload))\b\s*[(=]/);
  // and it is self-contained: no import, no reference to module scope
  assert.doesNotMatch(src, /\bimport\b|\brequire\(/);
});

// ---------------------------------------------------------------- the page code on board samples

const NO_TAGS = /<\/?[a-z][a-z0-9-]*[\s/>]/i;

test('LinkedIn: the company name is always in the copy (top card or the tab title), the company panel never', () => {
  const r = readPage(fixture('linkedin'), 'https://www.linkedin.com/jobs/view/4000000001/', postingOf('linkedin'));
  assert.equal(r.company, 'Contoso');
  // no company link in the top card and no mention in the body: the name comes from the tab title
  const bare = fixture('linkedin').replace('<div class="t5"><a href="/company/contoso/">Contoso</a></div>', '')
    .replace('<p><strong>Contoso</strong> builds payment rails for small shops.</p>', '<p>We build payment rails for small shops.</p>')
    .replace('Recruiter at Contoso', 'Recruiter');
  const b = readPage(bare, 'https://www.linkedin.com/jobs/view/4000000001/', postingOf('linkedin'));
  assert.equal(b.company, 'Contoso');
  assert.ok(b.text.startsWith('## Platform Engineer\nContoso\n'), b.text.slice(0, 60));
  for (const s of ['About the company', '12,000 followers']) assert.ok(!b.text.includes(s), `leaked: ${s}`);
});

test('LinkedIn: top card + "About the job" with the requirements block, sibling cards and buttons left out', () => {
  const r = readPage(fixture('linkedin'), 'https://www.linkedin.com/jobs/view/4000000001/', postingOf('linkedin'));
  assert.equal(r.method, 'linkedin');
  assert.equal(r.collapsed, false);
  assert.equal(r.h1, 'Platform Engineer');
  for (const s of ['Contoso', '## Platform Engineer', 'Poznań, Wielkopolskie, Poland', 'Remote', '$80/hr - $95/hr',
    '## About the job', '**What you will do:**', '- Run *Kubernetes* clusters on three clouds', 'Job no. JOB-7K2QX',
    '## Requirements added by the job poster', '- 5+ years of work experience with Kubernetes']) {
    assert.ok(r.text.includes(s), s);
  }
  for (const s of ['Reposted', 'applicants', 'Full-time', 'Easy Apply', 'Save', 'See less', 'People you can reach out to', 'Pat Example', 'About the company',
    '12,000 followers', 'More jobs', 'Fabrikam', 'Back to search', 'User Agreement', 'Job title Platform Engineer']) {
    assert.ok(!r.text.includes(s), `leaked: ${s}`);
  }
  assert.ok(r.text.indexOf('## Platform Engineer') < r.text.indexOf('## About the job'), 'top card first');
  assert.doesNotMatch(r.text, NO_TAGS);
});

test('LinkedIn: the Polish interface, a collapsed description, and a page without the heading', () => {
  const pl = fixture('linkedin').replace('About the job', 'Informacje o ofercie pracy')
    .replace('Requirements added by the job poster', 'Wymagania dodane przez publikującego ofertę pracy')
    .replace('People you can reach out to', 'Osoby, z którymi możesz się skontaktować');
  const r = readPage(pl, 'https://www.linkedin.com/jobs/view/4000000001/', postingOf('linkedin'));
  assert.equal(r.method, 'linkedin');
  assert.ok(r.text.includes('## Wymagania dodane przez publikującego ofertę pracy'));
  assert.ok(!r.text.includes('Pat Example'));

  const collapsed = readPage(fixture('linkedin').replace('<button>See less</button>', '<button>… more</button>'),
    'https://www.linkedin.com/jobs/view/4000000001/', postingOf('linkedin'));
  assert.equal(collapsed.collapsed, true);

  const old = readPage('<main><div id="job-details"><h1>Platform Engineer</h1><p>Old layout body text.</p></div></main>',
    'https://www.linkedin.com/jobs/view/4000000001/', postingOf('linkedin'));
  assert.equal(old.method, 'selector');
  assert.equal(old.selector, '#job-details');
  assert.match(old.warnings.join(), /About the job/);
});

test('justjoin, nofluffjobs, pracuj.pl, theprotocol: the board selectors take the posting and nothing around it', () => {
  const cases = [
    ['justjoin', 'https://justjoin.it/job-offer/northwind-traders-senior-go-engineer-warszawa-go',
      ['## Senior Go Engineer', '20 000 - 26 000 PLN', '- Go Advanced', '**Responsibilities**', '- Experience with Kafka', 'Warszawa, Prosta 1'],
      ['Similar offers', 'Initech', 'Apply', 'Brands']],
    ['nofluffjobs', 'https://nofluffjobs.com/pl/job/cloud-architect-tailspin-toys-remote',
      ['## Cloud Architect', 'Tailspin Toys 100% zdalnie', '25 000 – 30 000 PLN', '**zaprojektuje**', '*landing zones*', 'Ref. TT/CA/2026/14'],
      ['dolnośląskie', 'lubelskie', 'Zobacz podobne oferty', 'Initech', 'No Fluff Jobs']],
    ['pracuj_pl', 'https://www.pracuj.pl/praca/inzynier-devops-kielce,oferta,1000000001',
      ['## Inżynier DevOps (k/m/n)', 'Initech Sp. z o.o O firmie', '- Kielce\n  świętokrzyskie', '(do 10 gru)',
        'System wynagrodzeń: premia roczna', '## O firmie'],
      ['Asystent AI', 'Jan', '500 000 000', 'example.com', 'Imię', 'Praca › IT', 'ważna jeszcze', 'Rekrutujemy kandydatów', 'wakaty']],
    ['theprotocol', 'https://theprotocol.it/szczegoly/praca/openshift-architect,oferta,1',
      ['## OpenShift Architect', 'you can start ASAP', 'Woodgrove Bank', '- 5 lat pracy z Kubernetes lub OpenShift'],
      ['zapisz', 'Aplikuj', 'Wybraliśmy dla Ciebie', 'Fabrikam']],
  ];
  for (const [key, url, has, hasNot] of cases) {
    const file = key === 'pracuj_pl' ? 'pracuj' : key;
    const r = readPage(fixture(file), url, postingOf(key));
    assert.equal(r.method, 'selector', key);
    assert.equal(r.selector, postingOf(key).selector[0], key);
    for (const s of has) assert.ok(r.text.includes(s), `${key}: missing ${s}\n${r.text}`);
    for (const s of hasNot) assert.ok(!r.text.includes(s), `${key}: leaked ${s}`);
    assert.doesNotMatch(r.text, NO_TAGS, key);
    assert.ok(!looksLikeHtml(r.text), key);
  }
});

test('the selector misses: JSON-LD JobPosting.description (also double-escaped, in @graph), converted by tags', () => {
  const r = readPage(fixture('jsonld-only'), 'https://careers.fabrikam.example/jobs/1');
  assert.equal(r.method, 'jsonld');
  assert.equal(r.jsonld.title, 'Data Engineer');
  assert.equal(normalizePostingText(r.text), [
    '**Fabrikam** is hiring a Data Engineer to build the warehouse of its retail arm.', '',
    '## Responsibilities', '', '- Model data in dbt', '- Run Airflow pipelines', '  - batch', '  - streaming', '',
    '## Requirements', '', '1. 3+ years with SQL', '2. Python', 'Contract | B2B', 'Rate | 150 PLN/h', '',
    'Requisition ID: R-20417. We review every application within two weeks and reply to each candidate, whatever the outcome, by e-mail.',
  ].join('\n'));
  // a board selector that matches nothing falls through to JSON-LD, and says so
  const miss = readPage(fixture('pracuj').replace(/data-test="section-offerview"/, 'data-test="renamed"'),
    'https://www.pracuj.pl/praca/x,oferta,1', postingOf('pracuj_pl'));
  assert.equal(miss.method, 'jsonld');
  assert.equal(miss.text, 'Initech szuka inżyniera DevOps.');
  assert.match(miss.warnings.join(), /no posting\.selector matched/);
  // jsonld: false skips it
  assert.equal(readPage(fixture('jsonld-only'), 'https://x.example/', { jsonld: false }).method, null);
});

test('no selector, no JSON-LD: the heuristic takes the article around the h1, without menu, cookies, other openings, footer', () => {
  const r = readPage(fixture('heuristic'), 'https://adventure-works.example/jobs/sre');
  assert.equal(r.method, 'heuristic');
  assert.equal(r.selector, 'article');
  assert.ok(r.text.startsWith('## Site Reliability Engineer'));
  assert.ok(r.text.includes('- One of Go or Python'));
  for (const s of ['cookies', 'Careers', 'Other openings', 'Backend Engineer', 'Privacy']) assert.ok(!r.text.includes(s), s);
  // nothing at all: no method (the caller refuses), never the whole body
  const empty = readPage('<div><a href="/">Home</a></div>', 'https://x.example/');
  assert.equal(empty.method, null);
  assert.equal(empty.text, '');
});

test('the page facts: title, h1, canonical / og:url addresses, HTTP status, the page text for the closed check', () => {
  const env = pageEnv(fixture('justjoin'), 'https://justjoin.it/job-offer/x?utm_source=feed', { status: 404 });
  const r = evaluateIn(env, pageExpression(postingOf('justjoin')));
  assert.equal(r.status, 404);
  assert.equal(r.url, 'https://justjoin.it/job-offer/x?utm_source=feed');
  assert.deepEqual(r.urls, ['https://justjoin.it/job-offer/northwind-traders-senior-go-engineer-warszawa-go']);
  assert.equal(r.title, 'Senior Go Engineer - Northwind Traders - justjoin.it');
  assert.match(r.page_text, /Similar offers/);
  assert.doesNotMatch(r.page_text, /JobPosting/, 'no script text in the page text');
});

test('formatting never changes the plain form: a walker copy and the same text typed flat compare equal', () => {
  const r = readPage(fixture('nofluffjobs'), 'https://nofluffjobs.com/pl/job/x', postingOf('nofluffjobs'));
  const plain = toPlain(r.text);
  assert.ok(plain.includes('Szukamy osoby, która zaprojektuje platformę'));
  assert.ok(plain.includes('Znajomość landing zones'));
  assert.doesNotMatch(plain, /\*\*|^## |^- /m);
});

test('the next day the same posting gives the same copy: what changes daily is left out (LinkedIn top card, pracuj.pl counters)', () => {
  const li = (h) => readPage(h, 'https://www.linkedin.com/jobs/view/4000000001/', postingOf('linkedin')).text;
  const today = li(fixture('linkedin'));
  const tomorrow = li(fixture('linkedin').replace('Reposted 2 days ago', 'Reposted 3 days ago').replace('Over 100 applicants', 'Over 200 applicants'));
  assert.equal(postingKey(tomorrow), postingKey(today));
  assert.match(today.split('\n').slice(0, 3).join('\n'), /^## Platform Engineer\nContoso\nPoznań, Wielkopolskie, Poland · Remote · \$80\/hr - \$95\/hr$/);
  const pr = (h) => readPage(h, 'https://www.pracuj.pl/praca/inzynier-devops-kielce,oferta,1000000001', postingOf('pracuj_pl')).text;
  const p1 = pr(fixture('pracuj'));
  const p2 = pr(fixture('pracuj').replace('ważna jeszcze 12 dni', 'ważna jeszcze 11 dni').replace('2 wakaty', '1 wakat'));
  assert.equal(postingKey(p2), postingKey(p1));
  // a generic counter on a board without a list of its own
  const g = readPage('<html><body><main><h1>Data Engineer</h1><p>Posted 3 days ago</p><p>We build pipelines for a retail bank with Kafka and dbt every day of the week.</p></main></body></html>', 'https://careers.example.org/1', {}).text;
  assert.doesNotMatch(g, /Posted 3 days ago/);
});

test('LinkedIn top card: pills drawn as buttons, a Polish work mode, a bare city; missing fields are named', () => {
  const pills = fixture('linkedin').replace('<div class="t8"><span>Remote</span><span>Full-time</span><span>$80/hr - $95/hr</span></div>',
    '<div class="t8"><button>Zdalnie</button><button>Pełny etat</button><button>$80/hr - $95/hr</button></div>')
    .replace('<span>Poznań, Wielkopolskie, Poland</span>', '<span>Kraków</span>')
    .replace('<div class="t9">', '<div class="tx">Skills: Python, AWS, +8 more</div><div class="t9">');
  const r = readPage(pills, 'https://www.linkedin.com/jobs/view/4000000001/', postingOf('linkedin'));
  assert.match(r.text.split('\n')[2], /^Kraków · Zdalnie · \$80\/hr - \$95\/hr$/);
  assert.ok(!r.text.includes('Skills:'));
  const bare = readPage(fixture('linkedin').replace('<span>$80/hr - $95/hr</span>', ''), 'https://www.linkedin.com/jobs/view/4000000001/', postingOf('linkedin'));
  assert.ok(bare.warnings.some((w) => /LinkedIn top card: no rate/.test(w)));
});

test('a board selector that caught a small piece: JSON-LD is tried and wins when it holds the full text', () => {
  const html = `<html><head><title>X</title><script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title: 'Data Engineer', description: `<p>${'We build data pipelines with Kafka and dbt for a retail bank. '.repeat(12)}</p>` })}</script></head>
    <body><main><div data-test="section-offerview"><div><h1>Data Engineer</h1></div></div></main></body></html>`;
  const r = readPage(html, 'https://www.pracuj.pl/praca/x,oferta,1', postingOf('pracuj_pl'));
  assert.equal(r.method, 'jsonld');
  assert.ok(r.warnings.some((w) => /caught only/.test(w)));
});

test('a dropped list item does not leave its continuation line dangling', () => {
  const html = '<html><body><main><h1>Inżynier</h1><ul><li>ważna jeszcze 12 dni</li></ul><p>' + 'Treść ogłoszenia o pracy inżyniera. '.repeat(15) + '</p></main></body></html>';
  const r = readPage(html, 'https://example.org/x', { drop_lines: ['^ważna jeszcze \\d+ dni$'] });
  assert.doesNotMatch(r.text, /ważna jeszcze/);
});
