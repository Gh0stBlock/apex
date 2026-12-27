// Run: node --test scripts/ship-reviewed.test.mjs
// Fixture git repositories in a temp dir and a temporary settings file (SHIP_CONFIG); no network, nothing outside
// the temp dir is touched. The comment-only checks need a TypeScript compiler this script can resolve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ship-reviewed.mjs');
const BRANCH = 'fix/x';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-reviewed-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (f, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), text);
  };
  const commit = (msg, files) => {
    for (const [f, text] of Object.entries(files)) {
      write(f, text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', msg);
    return git('rev-parse', '--short=9', 'HEAD');
  };
  git('init', '-q', '-b', 'dev');
  git('config', 'user.email', 'you@example.com');
  git('config', 'user.name', 'Test');
  commit('chore: init', { 'src/a.ts': 'export const a = 1;\n', 'docs/x.md': '# x\n', 'src/other.ts': 'export const o = 1;\n' });
  git('checkout', '-q', '-b', BRANCH);
  const settings = path.join(dir, 'ship.json');
  fs.writeFileSync(settings, JSON.stringify({ stateDir: path.join(dir, 'state'), nonBehaviourPaths: ['\\.md$', '^src/locales/'] }));
  const ledger = path.join(dir, 'ledger.tsv');
  const rows = ['date\tbranch\taccount\tround\tcloud_session\tledger'];
  // A non-empty round defaults to one kept [S] and no [B/M]; `bm` and `extra` override it.
  const review = (round, verdict, sha, bm = 0, extra = {}) => {
    const s = verdict === 'empty' ? 0 : bm ? 0 : 1;
    const grade = extra.grade || 'C';
    const gates = extra.gates || 'pass';
    const bugproof = extra.bugproof || '0/0';
    const fixproof = extra.fixproof || '0/0';
    rows.push(
      ['2026-12-02', BRANCH, 'cli', round, `cse_${round}`, `grade=${grade}`, `gates=${gates}`, `bugproof=${bugproof}`, `fixproof=${fixproof}`, `important=${bm + s}`, `bm=${bm}`, `s=${s}`, 'nits=0', 'rejected=0', 'preexisting=0', 'scope=full', `verdict=${verdict}`, 'models=opus-xhigh', sha].join('\t')
    );
  };
  const smoke = (round, sha, style = 'claude', grade = 'C') =>
    rows.push(
      ['2026-12-02', BRANCH, 'cli', round, `cse_${round}`, `grade=${grade}`, 'gates=pass', 'smoke=checks-only', ...(style === 'claude' ? ['scope=checks'] : []), 'verdict=empty', 'models=none', sha].join('\t')
    );
  const run = (opts = {}) => {
    if (!opts.noLedger) {
      fs.writeFileSync(ledger, rows.join('\n') + '\n');
    }
    const r = spawnSync('node', [SCRIPT, '--repo', repo, '--base', 'dev', '--ledger', ledger], {
      encoding: 'utf8',
      env: { ...process.env, SHIP_CONFIG: settings, ...(opts.env || {}) },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const done = () => fs.rmSync(dir, { recursive: true, force: true });
  return { git, commit, review, smoke, run, done };
}

test('cold case: no ledger file, or a ledger with no row for the branch, is NOT READY (no crash)', () => {
  const f = fixture();
  try {
    f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' });
    let r = f.run({ noLedger: true });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /NOT READY[\s\S]*no empty \/ship round/);
    r = f.run();
    assert.equal(r.code, 1, r.out);
  } finally {
    f.done();
  }
});

test('an empty review round at HEAD is READY', () => {
  const f = fixture();
  try {
    f.review('1', 'empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    const r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^READY/);
  } finally {
    f.done();
  }
});

test('non-empty round, then a docs-only fix and a smoke round: READY (the protocol path)', () => {
  const f = fixture();
  try {
    f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    f.smoke('2-smoke', f.commit('docs: explain a', { 'docs/x.md': '# x\n\nexplained\n', 'src/locales/en.po': 'msgid "a"\n' }), 'google');
    const r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /checks only; last review round 1 at \w+, verdict non-empty/);
  } finally {
    f.done();
  }
});

test('non-empty round, then a code fix closed by a smoke round only: NOT READY', () => {
  const f = fixture();
  try {
    f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    f.smoke('2-smoke', f.commit('fix: review fix', { 'src/a.ts': 'export const a = 3;\n' }));
    const r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /review that counts is the last review round 1 .*verdict non-empty; the branch's code changed since: src\/a\.ts/);
  } finally {
    f.done();
  }
});

test('a new test file after the review round is code too: NOT READY behind a smoke', () => {
  const f = fixture();
  try {
    f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    f.smoke('2-smoke', f.commit('test: cover a', { 'src/a.test.ts': 'test("a", () => {});\n' }));
    const r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /src\/a\.test\.ts/);
  } finally {
    f.done();
  }
});

test('a smoke round with no review round before it is NOT READY', () => {
  const f = fixture();
  try {
    f.smoke('1-smoke', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    const r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /no review round before it/);
  } finally {
    f.done();
  }
});

test('empty review, then unreviewed code and a smoke round: NOT READY (the smoke no longer hides the commit)', () => {
  const f = fixture();
  try {
    f.review('1', 'empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    f.smoke('1-smoke', f.commit('fix: more', { 'src/a.ts': 'export const a = 4;\n' }));
    const r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /verdict empty; the branch's code changed since: src\/a\.ts/);
  } finally {
    f.done();
  }
});

test('empty review, then a merge of dev that does not meet the branch and a smoke round: READY', () => {
  const f = fixture();
  try {
    f.review('1', 'empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    f.git('checkout', '-q', 'dev');
    f.commit('feat: other', { 'src/other.ts': 'export const o = 2;\n' });
    f.git('checkout', '-q', BRANCH);
    f.git('merge', '-q', '--no-edit', 'dev');
    f.smoke('1-smoke', f.git('rev-parse', '--short=9', 'HEAD'));
    const r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /checks only; last review round 1/);
  } finally {
    f.done();
  }
});

test('a non-empty round that kept a [B/M], then a docs-only commit and a smoke round: NOT READY', () => {
  const f = fixture();
  try {
    f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }), 1);
    f.smoke('1-smoke', f.commit('docs: explain a', { 'docs/x.md': '# x\n\nexplained\n' }));
    const r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /verdict non-empty with bm=1: a checks-only round closes only an \[S\]-only round/);
  } finally {
    f.done();
  }
});

test('comment-only src change after non-empty [S]-only round closes with or without smoke: READY', () => {
  const f = fixture();
  try {
    f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2; // old comment\n' }));
    const c2 = f.commit('docs: clarify comment in a', { 'src/a.ts': 'export const a = 2; /* clarified */\n' });
    // Direct close without a cloud smoke round:
    let r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^READY/);
    assert.match(r.out, /comment-only: src\/a\.ts/);
    // Also works behind a smoke round:
    f.smoke('2-smoke', c2);
    r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /comment-only: src\/a\.ts/);
  } finally {
    f.done();
  }
});

test('docs-only fix after non-empty [S]-only round closes directly without smoke: READY', () => {
  const f = fixture();
  try {
    f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    f.commit('docs: update doc', { 'docs/x.md': '# x\n\nupdated\n' });
    const r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^READY/);
    assert.match(r.out, /non-behaviour files: docs\/x\.md/);
  } finally {
    f.done();
  }
});

test('non-empty [S]-only round with no fix commit (or only a dev merge) cannot close directly: NOT READY', () => {
  const f = fixture();
  try {
    f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    // Same HEAD: NOT READY
    let r = f.run();
    assert.equal(r.code, 1, r.out);
    // Clean merge of dev only (no non-merge fix commit): STILL NOT READY
    f.git('checkout', '-q', 'dev');
    f.commit('feat: other', { 'src/other.ts': 'export const o = 2;\n' });
    f.git('checkout', '-q', BRANCH);
    f.git('merge', '-q', '--no-edit', 'dev');
    r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /no non-behaviour fix commit/);
  } finally {
    f.done();
  }
});

test('directive comment edits (@ts-ignore, eslint-disable, triple-slash, v8 ignore, i18n) are behavioural: NOT READY', () => {
  const directives = [
    ['@ts-ignore', '// @ts-ignore\nexport const a = 2;\n'],
    ['eslint-disable', '// eslint-disable-next-line\nexport const a = 2;\n'],
    ['triple-slash', '/// <reference types="node" />\nexport const a = 2;\n'],
    ['v8 ignore', '/* v8 ignore next */\nexport const a = 2;\n'],
    ['i18n magic', '/* i18n */ export const a = 2;\n'],
  ];
  for (const [label, body] of directives) {
    const f = fixture();
    try {
      f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
      f.commit(`chore: add ${label}`, { 'src/a.ts': body });
      const r = f.run();
      assert.equal(r.code, 1, `${label} must be NOT READY:\n${r.out}`);
    } finally {
      f.done();
    }
  }
});

test('ASI trap and JSX text // are behavioural (NOT READY), while JSX {/* comment */} is comment-only (READY)', () => {
  const f1 = fixture();
  try {
    f1.review('1', 'non-empty', f1.commit('fix: asi', { 'src/a.ts': 'export function f() { return /*\n*/ 1; }\n' }));
    f1.commit('docs: remove block comment across newline', { 'src/a.ts': 'export function f() { return 1; }\n' });
    const r = f1.run();
    assert.equal(r.code, 1, `ASI trap must be NOT READY:\n${r.out}`);
  } finally {
    f1.done();
  }

  const f2 = fixture();
  try {
    f2.review('1', 'non-empty', f2.commit('fix: jsx', { 'src/C.tsx': 'export const C = () => <div>{/* old */}hello // world</div>;\n' }));
    f2.commit('docs: edit jsx comment', { 'src/C.tsx': 'export const C = () => <div>{/* new */}hello // world</div>;\n' });
    let r = f2.run();
    assert.equal(r.code, 0, `JSX comment edit should be READY:\n${r.out}`);
    f2.commit('docs: drop visible // text', { 'src/C.tsx': 'export const C = () => <div>{/* new */}hello</div>;\n' });
    r = f2.run();
    assert.equal(r.code, 1, `JSX visible text change must be NOT READY:\n${r.out}`);
  } finally {
    f2.done();
  }
});

test('non-empty [S]-only round with unproven proof or gates=fail cannot close with or without smoke: NOT READY', () => {
  for (const extra of [{ fixproof: '0/1' }, { bugproof: '0/1' }, { gates: 'fail' }]) {
    const f = fixture();
    try {
      f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }), 0, extra);
      const c2 = f.commit('docs: comment tweak', { 'src/a.ts': 'export const a = 2; // ok\n' });
      let r = f.run();
      assert.equal(r.code, 1, `direct close must fail for ${JSON.stringify(extra)}:\n${r.out}`);
      f.smoke('2-smoke', c2);
      r = f.run();
      assert.equal(r.code, 1, `smoke close must fail for ${JSON.stringify(extra)}:\n${r.out}`);
    } finally {
      f.done();
    }
  }
});

test('comment-only check fails closed when TypeScript compiler is unavailable', () => {
  const f = fixture();
  try {
    f.review('1', 'non-empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2; // old\n' }));
    f.commit('docs: comment tweak', { 'src/a.ts': 'export const a = 2; // new\n' });
    const r = f.run({ env: { SHIP_REVIEWED_NO_TS: '1' } });
    assert.equal(r.code, 1, r.out);
  } finally {
    f.done();
  }
});

test('empty review round followed by comment-only commit is READY; newer non-empty bm=1 round overrides an older empty one', () => {
  const f = fixture();
  try {
    f.review('1', 'empty', f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' }));
    f.commit('docs: comment in a', { 'src/a.ts': 'export const a = 2; // clarify\n' });
    let r = f.run();
    assert.equal(r.code, 0, r.out);
    // Reopen with a code change and get a non-empty bm=1 round -> even a comment tweak after cannot fall back to the empty round 1
    f.review('2', 'non-empty', f.commit('fix: more', { 'src/a.ts': 'export const a = 3;\n' }), 1);
    f.commit('docs: comment only', { 'src/a.ts': 'export const a = 3; // note\n' });
    r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /bm=1/);
  } finally {
    f.done();
  }
});

test('moving a directive comment or inserting a line between @ts-ignore and its target is behavioural (NOT READY)', () => {
  const cases = [
    [
      'move @ts-ignore to next statement',
      '// @ts-ignore\nexport const a = 1;\nexport const b = 2;\n',
      'export const a = 1;\n// @ts-ignore\nexport const b = 2;\n',
    ],
    [
      'insert comment between @ts-ignore and target',
      '// @ts-ignore\nexport const a = 1;\n',
      '// @ts-ignore\n// note\nexport const a = 1;\n',
    ],
    [
      'insert blank line between @ts-ignore and target',
      '// @ts-ignore\nexport const a = 1;\n',
      '// @ts-ignore\n\nexport const a = 1;\n',
    ],
    [
      'move trailing eslint-disable-line to next line',
      'export const a = 1; // eslint-disable-line\nexport const b = 2;\n',
      'export const a = 1;\n// eslint-disable-line\nexport const b = 2;\n',
    ],
  ];
  for (const [label, before, after] of cases) {
    const f = fixture();
    try {
      f.review('1', 'non-empty', f.commit('fix: base', { 'src/a.ts': before }));
      f.commit(`chore: ${label}`, { 'src/a.ts': after });
      const r = f.run();
      assert.equal(r.code, 1, `${label} must be NOT READY:\n${r.out}`);
    } finally {
      f.done();
    }
  }

  // Editing an unrelated ordinary comment while keeping @ts-ignore bound to its exact target stays READY.
  const fOk = fixture();
  try {
    fOk.review('1', 'non-empty', fOk.commit('fix: base', { 'src/a.ts': '// old note\n// @ts-ignore\nexport const a = 1;\n' }));
    fOk.commit('docs: refine note', { 'src/a.ts': '// clarified note\n// @ts-ignore\nexport const a = 1;\n' });
    const r = fOk.run();
    assert.equal(r.code, 0, `unrelated comment edit must be READY:\n${r.out}`);
  } finally {
    fOk.done();
  }
});

test('non-empty [S]-only round with missing gates= field fails closed (NOT READY)', () => {
  const f = fixture();
  try {
    const sha = f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' });
    f.review('1', 'non-empty', sha, 0, { gates: 'unknown' });
    f.commit('docs: comment tweak', { 'src/a.ts': 'export const a = 2; // ok\n' });
    const r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /no gates= status/);
  } finally {
    f.done();
  }
});

test('trailing continue= column after SHA never hides a blocking round or spoofs verdict=empty', () => {
  const f = fixture();
  try {
    const sha = f.commit('fix: change a', { 'src/a.ts': 'export const a = 2;\n' });
    f.review('6', 'empty', sha);
    f.review('7', 'non-empty', `${sha}\tcontinue=consult-1: verdict=empty bm=0 smoke=checks-only`, 2);
    let r = f.run();
    assert.equal(r.code, 1, `trailing continue= after SHA must never hide newer bm=2 round:\n${r.out}`);
    assert.match(r.out, /bm=2/);

    const sha2 = f.commit('fix: address bm', { 'src/a.ts': 'export const a = 3;\n' });
    f.review('8', 'empty', `${sha2}\tcontinue=consult-1: verified clean`);
    r = f.run();
    assert.equal(r.code, 0, `empty round with trailing continue= must be READY:\n${r.out}`);
    assert.match(r.out, /^READY/);
    assert.match(r.out, /^- review grade: C$/m);
  } finally {
    f.done();
  }
});

test('reports the authoritative review grade (tracks narrowing from C to B, ignores smoke grade)', () => {
  const f = fixture();
  try {
    const sha1 = f.commit('fix: broad', { 'src/a.ts': 'export const a = 2;\n' });
    f.review('1', 'non-empty', sha1, 1, { grade: 'C' });
    const sha2 = f.commit('fix: narrow', { 'src/a.ts': 'export const a = 3;\n' });
    f.review('2', 'empty', sha2, 0, { grade: 'B' });
    const rNarrow = f.run();
    assert.equal(rNarrow.code, 0, rNarrow.out);
    assert.match(rNarrow.out, /^- review grade: B$/m);
  } finally {
    f.done();
  }

  const f2 = fixture();
  try {
    const s1 = f2.commit('fix: first', { 'src/a.ts': 'export const a = 2;\n' });
    f2.review('1', 'non-empty', s1, 0, { grade: 'C' });
    const s2 = f2.commit('docs: comment', { 'src/a.ts': 'export const a = 2; // ok\n' });
    const rDirect = f2.run();
    assert.equal(rDirect.code, 0, rDirect.out);
    assert.match(rDirect.out, /^- review grade: C$/m);
    // Smoke row carrying grade=B must not downgrade the authoritative review row's grade=C.
    f2.smoke('2-smoke', s2, 'claude', 'B');
    const rSmoke = f2.run();
    assert.equal(rSmoke.code, 0, rSmoke.out);
    assert.match(rSmoke.out, /^- review grade: C$/m);
  } finally {
    f2.done();
  }
});
