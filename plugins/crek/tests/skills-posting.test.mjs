// SPDX-License-Identifier: GPL-3.0-only
// The copies of postings (jobs.posting_text) are read in bulk by scripts only: no skill, reference
// or agent tells the model to list them; one posting is read with jobs:posting ID.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const walk = (d) => readdirSync(d, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.md') ? [join(d, e.name)] : []));

test('no skill, reference or agent lists posting_text (only has_posting_text, or one row with jobs:posting)', () => {
  for (const f of [...walk(join(ROOT, 'skills')), ...walk(join(ROOT, 'agents'))]) {
    for (const [i, line] of readFileSync(f, 'utf8').split('\n').entries()) {
      if (/never `jobs:list --fields …,posting_text`/i.test(line)) continue; // the rule itself
      assert.doesNotMatch(line, /--fields[^`|]*\bposting_text\b/, `${f}:${i + 1}: ${line.trim()}`);
      assert.doesNotMatch(line, /jobs:list[^`|]*--in-posting[^`|]*--fields[^`|]*posting_text/, `${f}:${i + 1}`);
    }
  }
});

test('the comparing agent reads two copies, never the pipeline', () => {
  const text = readFileSync(join(ROOT, 'agents', 'comparer.md'), 'utf8');
  assert.doesNotMatch(text, /crek\.config\.json jobs:list/);
  assert.match(text, /^tools: Read$/m);
});
