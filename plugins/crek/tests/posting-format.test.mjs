// SPDX-License-Identifier: GPL-3.0-only
// crek-posting-format: the one definition of CREK posting text — normalisation, the limit, the HTML
// check, the plain form comparisons use and the key that says "the same text".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  looksLikeHtml, normalizePostingText, postingTextValue, toPlain, postingKey, shingles, containment,
  POSTING_TEXT_LIMIT, TRUNCATION_MARK, PostingTextError,
} from '../assets/crek-posting-format.mjs';

test('HTML is refused; a tag named in a sentence or "<3 years" is not HTML', () => {
  for (const html of ['<div>a</div><p>b</p>', 'a<br>b<br>c<br>d', '<a href="x">l</a> <span class="y">z</span>', '<script>alert(1)</script>', '<ul><li>a</li><li>b</li></ul>']) {
    assert.equal(looksLikeHtml(html), true, html);
  }
  for (const text of ['<3 lata doświadczenia', 'semantic <header>, <nav> and <main> elements', 'C++ <T> templates', 'a < b > c',
    'Znajomość <div class="a"> oraz <span class="b">', 'two line breaks: <br> and <br/>']) {
    assert.equal(looksLikeHtml(text), false, text);
  }
  assert.throws(() => postingTextValue('<p>x</p><p>y</p>'), PostingTextError);
  assert.throws(() => postingTextValue(42), PostingTextError);
});

test('normalisation: whitespace only — list indents and formatting marks stay', () => {
  const raw = '\n\n## Wymagania  \r\n- **Kubernetes**\t\n  - *Helm* \n\n\n\nKoniec\u0007\n';
  assert.equal(normalizePostingText(raw), '## Wymagania\n- **Kubernetes**\n  - *Helm*\n\nKoniec');
  assert.deepEqual(postingTextValue(''), { text: null, truncated: false });
});

test('the limit: cut at a line, the mark at the end, no unpaired ** left', () => {
  const line = `**${'word '.repeat(30)}** ${'x'.repeat(60)}`;
  const { text, truncated } = postingTextValue(Array(800).fill(line).join('\n'));
  assert.equal(truncated, true);
  assert.ok(text.length <= POSTING_TEXT_LIMIT);
  assert.ok(text.endsWith(TRUNCATION_MARK));
  for (const l of text.split('\n')) assert.equal((l.match(/\*\*/g) ?? []).length % 2, 0, l.slice(0, 40));
});

test('plain form: no marks, the same words with or without formatting; idempotent; C* and 5 * 3 stay', () => {
  const rich = '## Requirements\n- **Job no.:** JOB-7K2QX\n  1. *Terraform* | AWS\n\nC* and 5 * 3';
  const plain = 'Requirements\nJob no.: JOB-7K2QX\nTerraform AWS\n\nC* and 5 * 3';
  assert.equal(toPlain(rich), plain);
  assert.equal(toPlain(toPlain(rich)), toPlain(rich));
  assert.equal(postingKey(rich), postingKey(plain));
  assert.equal(postingKey('**A**  b'), postingKey('a b'));
  assert.notEqual(postingKey('a b'), postingKey('a c'));
  assert.equal(postingKey(''), null);
});

test('shingles and containment: an intro and a footer around the same text keep it high', () => {
  const body = 'We build a payment platform on Kubernetes and Kafka for a retail bank and need an engineer to run it in production with Terraform';
  const a = shingles(body);
  const b = shingles(`Our agency recruits for a client. ${body}. Apply today, privacy clause applies.`);
  assert.ok(containment(a, b) > 0.95);
  assert.ok(containment(a, shingles('A completely different posting about frontend work in React and design systems for a shop')) < 0.1);
});

test('the same posting needs overlap in both directions: a section added or a fragment is not "the same"', async () => {
  const { compareTexts } = await import('../assets/crek-posting-format.mjs');
  const words = (seed, n) => Array.from({ length: n }, (_, i) => `w${(seed * 7919 + i * 104729) % 100003}`).join(' ');
  const base = words(1, 300);
  assert.equal(compareTexts(base, base.replace('w', 'W')).verdict, 'same');
  const added = `${base} ${words(2, 120)}`; // a new requirements section, the old text all still there
  const r = compareTexts(base, added);
  assert.equal(r.containment, 1);
  assert.ok(r.similarity < 0.95, String(r.similarity));
  assert.equal(r.verdict, 'unsure');
  const fragment = base.split(' ').slice(0, 60).join(' ');
  assert.equal(compareTexts(fragment, base).verdict, 'unsure');
  const oneWord = base.split(' ').map((w, i) => (i === 150 ? 'typo' : w)).join(' ');
  assert.equal(compareTexts(base, oneWord).verdict, 'same');
  assert.equal(compareTexts(base, words(3, 300)).verdict, 'different');
});
