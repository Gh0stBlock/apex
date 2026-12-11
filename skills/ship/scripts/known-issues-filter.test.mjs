// Run: node --test scripts/known-issues-filter.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderKnownIssues, selectKnownIssues } from './known-issues-filter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KNOWN = [
  'Known issues already on the base branch. Triage only.',
  '',
  '- 2026-10-18 · src/features/checkout/provider/widgets/payment-form/form/PaymentForm.tsx:100 · old entry on the checkout screens',
  '- 2026-10-19 · src/features/checkout/provider/api/use-orders.ts:12 · a sibling hook of the order list',
  '- web app: `use-payment-submit-confirmation.ts:72-94` keeps the old cart (undated, found in round 6).',
  '- 2026-11-30 · src/locales/de.po · a catalog entry',
  '- 2026-12-01 · src/features/checkout/common/widgets/payment-form/form/use-payment-form-controller.ts:183 · cold overwrite',
  '- 2026-12-01 · src/app/(app)/account/layout.tsx:27 · shared modal section',
  '- 2026-11-20 · `helpers.ts:135` in ui/form-controls · generic name only',
  '- 2026-12-02 · src/features/checkout/provider/widgets/payment-form/form/PaymentForm.tsx · newest, same file as the first',
].join('\n');

test('cold case: missing or empty known-issues gives "(none)", no files keeps nothing', () => {
  assert.equal(renderKnownIssues('', ['src/a.ts']), '(none)');
  assert.equal(renderKnownIssues('   \n', []), '(none)');
  const none = selectKnownIssues(KNOWN, []);
  assert.deepEqual(none.selected, []);
  assert.equal(none.total, 8);
  assert.match(renderKnownIssues(KNOWN, []), /none of the 8 entries/);
});

test('directory words and short or catalog stems never match (a looser filter kept everything)', () => {
  const { selected } = selectKnownIssues(KNOWN, ['src/locales/de.po', 'src/features/checkout/provider/widgets/Other.tsx']);
  // de.po matches only by its exact path, never by the stem "de"; "checkout" or "provider" match nothing.
  assert.deepEqual(selected, ['- 2026-11-30 · src/locales/de.po · a catalog entry']);
});

test('exact path or specific filename, newest first, undated entries dated by their place in the file', () => {
  const { selected } = selectKnownIssues(KNOWN, [
    'src/features/checkout/provider/widgets/payment-form/form/PaymentForm.tsx',
    'src/features/checkout/common/widgets/payment-form/form/use-payment-form-controller.ts',
    'src/features/checkout/common/widgets/payment-form/use-payment-submit-confirmation.ts',
  ]);
  assert.equal(selected.length, 4);
  assert.match(selected[0], /^- 2026-12-02 · .*newest/);
  assert.match(selected[1], /^- 2026-12-01 · .*use-payment-form-controller/);
  assert.match(selected[2], /^- web app: `use-payment-submit-confirmation/);
  assert.match(selected[3], /^- 2026-10-18 · .*old entry/);
});

test('a name is matched whole: orders.ts is not use-orders.ts, Form.tsx is not PaymentForm.tsx', () => {
  const { selected } = selectKnownIssues(KNOWN, ['src/features/x/orders.ts', 'src/features/y/Form.tsx']);
  assert.deepEqual(selected, []);
});

test('generic stems match only by exact path; findings files add siblings outside the diff', () => {
  assert.deepEqual(selectKnownIssues(KNOWN, ['src/features/ui/form-controls/helpers.ts']).selected, []);
  assert.deepEqual(selectKnownIssues(KNOWN, ['src/app/(app)/account/layout.tsx']).selected.length, 1);
  assert.deepEqual(selectKnownIssues(KNOWN, ['src/app/(app)/other/layout.tsx']).selected, []);
  const withFinding = selectKnownIssues(KNOWN, ['src/a.ts'], ['src/features/checkout/provider/api/use-orders.ts']);
  assert.equal(withFinding.selected.length, 1);
});

test('no character cap: every match is kept however long the file is', () => {
  const many = ['Header.', ...Array.from({ length: 900 }, (_, i) => `- 2026-11-${String((i % 28) + 1).padStart(2, '0')} · src/features/portfolio/PortfolioSummaryCard.tsx:${i} · ${'x'.repeat(200)}`)].join('\n');
  const out = renderKnownIssues(many, ['src/features/portfolio/PortfolioSummaryCard.tsx']);
  assert.equal(out.split('\n').filter((l) => l.startsWith('- ')).length, 900);
  assert.ok(out.length > 180_000);
  assert.match(out.split('\n')[2], /^- 2026-11-28/);
});

test('CLI: lists in files, prints header, entries and count; a missing known file is "(none)"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-filter-'));
  try {
    fs.writeFileSync(path.join(dir, 'known.md'), KNOWN);
    fs.writeFileSync(path.join(dir, 'files.txt'), 'src/app/(app)/account/layout.tsx\n\n');
    fs.writeFileSync(path.join(dir, 'findings.txt'), 'src/features/checkout/provider/api/use-orders.ts\n');
    const run = (...a) => execFileSync('node', [path.join(HERE, 'known-issues-filter.mjs'), ...a], { encoding: 'utf8' });
    const out = run('--known', path.join(dir, 'known.md'), '--files', path.join(dir, 'files.txt'), '--findings-files', path.join(dir, 'findings.txt'));
    const lines = out.trim().split('\n');
    assert.equal(lines[0], 'Known issues already on the base branch. Triage only.');
    assert.match(lines[2], /^- 2026-12-01 · src\/app/);
    assert.match(lines[3], /^- 2026-10-19 · .*use-orders\.ts/);
    assert.match(lines.at(-1), /^\(2 of 8 entries kept/);
    assert.equal(run('--known', path.join(dir, 'absent.md'), '--files', path.join(dir, 'files.txt')).trim(), '(none)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
