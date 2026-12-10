// SPDX-License-Identifier: GPL-3.0-only
// boards.json `listing`: how each board orders and filters results, and the stop rule a scan uses
// there. The rule must follow from the facts recorded next to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import './fixtures/chrome-shared-env.mjs';

const read = (f) => JSON.parse(readFileSync(fileURLToPath(new URL(`../assets/${f}`, import.meta.url)), 'utf8'));
const BOARDS = read('boards.json').boards;
const LISTING = read('crek.schema.json').$defs.listing;
const RULES = ['time_filter', 'date_order', 'date_order_unverified', 'low_quality'];

test('the schema and the config check know the same stop rules', () => {
  assert.deepEqual(LISTING.properties.stop_rule.enum, RULES);
  const check = readFileSync(fileURLToPath(new URL('../assets/crek-config-check.mjs', import.meta.url)), 'utf8');
  assert.match(check, new RegExp(`STOP_RULES = \\[${RULES.map((r) => `'${r}'`).join(', ')}\\]`));
});

test('every listing uses only schema fields and a known stop rule, and says where its facts come from', () => {
  const fields = Object.keys(LISTING.properties);
  for (const b of BOARDS.filter((x) => x.listing)) {
    const l = b.listing;
    assert.ok(RULES.includes(l.stop_rule), `${b.key}: ${l.stop_rule}`);
    for (const k of Object.keys(l)) assert.ok(fields.includes(k), `${b.key}: unknown listing field ${k}`);
    assert.ok(l.verified && typeof l.verified === 'string', `${b.key}: no verified note`);
  }
});

test('the stop rule follows from the facts: filter first, then strict date order, else low quality', () => {
  for (const b of BOARDS.filter((x) => x.listing)) {
    const l = b.listing;
    const hasFilter = Array.isArray(l.time_filter) && l.time_filter.length > 0;
    const expected = hasFilter ? 'time_filter'
      : l.strict_date_order === true ? 'date_order'
        : l.strict_date_order === null && l.date_sort ? 'date_order_unverified'
          : 'low_quality';
    assert.equal(l.stop_rule, expected, b.key);
    if (l.stop_rule === 'low_quality') assert.ok(l.low_quality_reason, `${b.key}: low_quality without a reason`);
  }
});

test('the researched boards carry a listing', () => {
  const keys = BOARDS.filter((x) => x.listing).map((x) => x.key);
  for (const k of ['justjoin', 'nofluffjobs', 'pracuj_pl', 'theprotocol', 'linkedin', 'indeed_pl', 'remoteok', 'himalayas']) {
    assert.ok(keys.includes(k), k);
  }
});

// boards.json `posting`: where the posting's own text is on the board's page (crek-posting-text.mjs).
const POSTING_FIELDS = ['selector', 'exclude', 'drop_lines', 'jsonld', 'strategy', 'verified', 'notes'];
const STRATEGIES = ['linkedin'];

test('every posting block: selector / exclude are lists of non-empty, parseable CSS selectors, and it says where it comes from', async () => {
  const { parseSelectorList } = await import('./fixtures/mini-dom.mjs');
  const schema = read('crek.schema.json').$defs.posting;
  const fields = schema?.properties ? Object.keys(schema.properties) : POSTING_FIELDS;
  for (const b of BOARDS.filter((x) => x.posting)) {
    const p = b.posting;
    for (const k of Object.keys(p)) assert.ok(fields.includes(k), `${b.key}: unknown posting field ${k}`);
    for (const k of ['selector', 'exclude']) {
      if (p[k] === undefined && k === 'exclude') continue;
      assert.ok(Array.isArray(p[k]), `${b.key}: posting.${k} is not a list`);
      for (const s of p[k]) {
        assert.ok(typeof s === 'string' && s.trim(), `${b.key}: empty posting.${k} entry`);
        assert.doesNotThrow(() => parseSelectorList(s), `${b.key}: posting.${k} "${s}" is not a selector`);
      }
    }
    assert.ok(typeof p.verified === 'string' && p.verified.trim(), `${b.key}: posting without verified`);
    if (p.jsonld !== undefined) assert.equal(typeof p.jsonld, 'boolean', `${b.key}: posting.jsonld`);
    for (const re of p.drop_lines ?? []) assert.doesNotThrow(() => new RegExp(re, 'i'), `${b.key}: drop_lines ${re}`);
    if (p.strategy !== undefined) assert.ok(STRATEGIES.includes(p.strategy), `${b.key}: unknown strategy ${p.strategy}`);
    assert.ok(p.selector.length || p.strategy || p.jsonld, `${b.key}: a posting block that finds nothing`);
  }
});

test('the boards of the 18.11 prototype carry a posting block; LinkedIn goes by its headings', () => {
  for (const k of ['justjoin', 'nofluffjobs', 'pracuj_pl', 'theprotocol', 'linkedin']) {
    assert.ok(BOARDS.find((x) => x.key === k)?.posting, k);
  }
  assert.equal(BOARDS.find((x) => x.key === 'linkedin').posting.strategy, 'linkedin');
  // the quick-apply section of pracuj.pl holds the candidate's own details: never copied
  assert.ok(BOARDS.find((x) => x.key === 'pracuj_pl').posting.exclude.includes('[data-test="section-quick-applying-footer"]'));
});

test('inhire: the site search does not work — categories, offers one by one, a low-quality search', () => {
  const b = BOARDS.find((x) => x.key === 'inhire');
  assert.match(b.notes, /search does not work/);
  assert.match(b.notes, /categories/);
  assert.match(b.notes, /publication date/);
  assert.equal(b.listing.stop_rule, 'low_quality');
  assert.match(b.listing.low_quality_reason, /search does not work/);
});
