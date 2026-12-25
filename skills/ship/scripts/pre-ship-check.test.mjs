// Run: node --test scripts/pre-ship-check.test.mjs
// Fixture git repositories with a fake `pnpm` first on PATH: no real eslint, prettier or test runner is run, and a
// temporary settings file (SHIP_CONFIG): nothing outside the temp dir is read or written.
// The fake prettier calls a file unformatted when it holds the word UGLY, and formats by removing that word;
// formatting a text that holds CRASH exits 2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pre-ship-check.mjs');
const FAKE_PNPM = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_PNPM_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'exec' && args[1] === 'vitest' && args[2] === 'run') {
  const file = args[3];
  const src = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
  // Test convention for fake vitest: "// REQUIRE <path> HAS <needle>" fails when needle is absent in <path>.
  const m = src.match(/REQUIRE\\s+(\\S+)\\s+HAS\\s+(\\S+)/);
  if (m) {
    const target = fs.readFileSync(path.join(process.cwd(), m[1]), 'utf8');
    if (!target.includes(m[2])) {
      console.log('FAIL ' + file);
      console.log('AssertionError: expected ' + m[1] + ' to include ' + m[2]);
      console.log(' Tests  1 failed | 1 passed (2)');
      process.exit(1);
    }
  }
  console.log(' Tests  2 passed (2)');
  process.exit(0);
}
if (args[0] === 'exec' && args[1] === 'prettier') {
  if (args[2] === '--stdin-filepath') {
    const text = fs.readFileSync(0, 'utf8');
    if (text.includes('CRASH')) process.exit(2);
    process.stdout.write(text.replace(/UGLY/g, ''));
    process.exit(0);
  }
  const files = args.slice(2).filter((a) => !a.startsWith('--'));
  const known = files.filter((f) => /\\.(ts|tsx|mjs|md|json)$/.test(f));
  const bad = known.filter((f) => fs.readFileSync(f, 'utf8').includes('UGLY'));
  console.log('Checking formatting...');
  for (const f of bad) console.error('[warn] ' + f);
  if (bad.length) console.error('[warn] Code style issues found in ' + bad.length + ' files. Run Prettier with --write to fix.');
  process.exit(bad.length ? 1 : 0);
}
process.exit(0);
`;

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-ship-'));
  const repo = path.join(dir, 'repo');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'pnpm.log');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'pnpm'), FAKE_PNPM, { mode: 0o755 });
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (msg, files) => {
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', msg);
  };
  git('init', '-q', '-b', 'dev');
  git('config', 'user.email', 'you@example.com');
  git('config', 'user.name', 'Test');
  commit('chore: init', {
    'package.json': JSON.stringify({ scripts: { lint: 'eslint .' }, devDependencies: { prettier: '3.6.2' } }),
    'src/dirty.ts': 'export const d = 1; // UGLY\n',
    'src/clean.ts': 'export const c = 1;\n',
    'src/crash.ts': 'export const x = 1; // CRASH UGLY\n',
  });
  git('checkout', '-q', '-b', 'fix/x');
  const settings = path.join(dir, 'ship.json');
  fs.writeFileSync(
    settings,
    JSON.stringify({
      stateDir: path.join(dir, 'state'),
      preflight: {
        addedLineRules: [
          { pattern: '\\bconsole\\.log\\(', files: '^src/', excludeFiles: '(^|/)(debug|scripts)/|\\.test\\.', message: 'console.log in shipped code', level: 'warn' },
          { pattern: '\\bdebugger\\b', files: '\\.(ts|tsx)$', message: 'debugger statement', level: 'error' },
        ],
      },
    })
  );
  const run = (extraArgs = []) => {
    const preflightLog = path.join(dir, 'preflight.tsv');
    const r = spawnSync('node', [SCRIPT, '--repo', repo, '--base', 'dev', ...extraArgs], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_PNPM_LOG: log, PRE_SHIP_LOG: preflightLog, SHIP_CONFIG: settings },
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const logged = fs.existsSync(preflightLog) ? fs.readFileSync(preflightLog, 'utf8').trim().split('\n').filter(Boolean) : [];
    return { code: r.status, out: r.stdout + r.stderr, calls, logged };
  };
  const writeRound = (name, text) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, text);
    return p;
  };
  return { git, commit, run, writeRound, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('cold case: nothing since the base passes and runs no pnpm at all', () => {
  const f = fixture();
  try {
    const r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /PRE-SHIP OK \(0 commit\(s\), 0 changed file\(s\)\)/);
    assert.deepEqual(r.calls, []);
  } finally {
    f.done();
  }
});

test('prettier blocks only files the branch unformatted or added unformatted, not those already dirty on the base', () => {
  const f = fixture();
  try {
    f.commit('fix: edit files', {
      'src/dirty.ts': 'export const d = 2; // UGLY\n',
      'src/clean.ts': 'export const c = 2; // UGLY\n',
      'src/new.ts': 'export const n = 1; // UGLY\n',
      'src/ok.ts': 'export const k = 1;\n',
      'src/locales/en.po': 'msgid "UGLY"\n',
    });
    const r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /prettier: unformatted file\(s\) that were formatted on the base .*: src\/clean\.ts, src\/new\.ts\n/);
    assert.match(r.out, /1 file\(s\) already unformatted on the base, not blocking: src\/dirty\.ts/);
    const check = r.calls.find((c) => c[1] === 'prettier' && c[2] === '--check');
    assert.deepEqual(check.slice(0, 4), ['exec', 'prettier', '--check', '--ignore-unknown']);
  } finally {
    f.done();
  }
});

test('an edit that keeps an already unformatted file unformatted passes', () => {
  const f = fixture();
  try {
    f.commit('fix: edit dirty file', { 'src/dirty.ts': 'export const d = 3; // UGLY\n' });
    const r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /PRE-SHIP OK \(1 commit\(s\), 1 changed file\(s\)\)/);
  } finally {
    f.done();
  }
});

test('eslint and prettier run in batches of 40 instead of skipping a PR above 40 files', () => {
  const f = fixture();
  try {
    f.commit('feat: many files', Object.fromEntries(Array.from({ length: 85 }, (_, i) => [`src/m/f${i}.ts`, `export const v${i} = ${i};\n`])));
    const r = f.run();
    assert.equal(r.code, 0, r.out);
    const eslint = r.calls.filter((c) => c[1] === 'eslint');
    assert.deepEqual(eslint.map((c) => c.length - 3), [40, 40, 5]);
    assert.equal(r.calls.filter((c) => c[1] === 'prettier' && c[2] === '--check').length, 3);
  } finally {
    f.done();
  }
});

test('a file already unformatted on the base and only moved on the branch is excused (base copy under its old path)', () => {
  const f = fixture();
  try {
    f.git('mv', 'src/dirty.ts', 'src/dirty-moved.ts');
    f.git('commit', '-q', '-m', 'refactor: move dirty file');
    const r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /already unformatted on the base, not blocking: src\/dirty-moved\.ts/);
  } finally {
    f.done();
  }
});

test('a prettier failure on the base copy blocks instead of excusing the file', () => {
  const f = fixture();
  try {
    f.commit('fix: edit crash file', { 'src/crash.ts': 'export const x = 2; // CRASH UGLY\n' });
    const r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /formatted on the base .*: src\/crash\.ts \(prettier failed on the base copy of src\/crash\.ts, so it is not excused\)/);
    assert.equal(r.logged.length, 1);
    assert.match(r.logged[0], /\tfix\/x\t[0-9a-f]{9}\tfail\twarn=0\tprettier\trepo$/);
  } finally {
    f.done();
  }
});

test('added-line rules: a warning never blocks and respects its file filters, an error blocks', () => {
  const f = fixture();
  try {
    f.commit('feat: logging', {
      'src/orders/PaymentForm.tsx': 'export const x = () => console.log(1);\n',
      'src/debug/Panel.tsx': 'export const d = () => console.log(2);\n',
      'src/orders/PaymentForm.test.tsx': 'export const t = () => console.log(3);\n',
      'tools/report.ts': 'export const r = () => console.log(4);\n',
    });
    let r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /PRE-SHIP WARNINGS \(non-blocking\):/);
    assert.match(r.out, /PaymentForm\.tsx: console\.log in shipped code/);
    assert.doesNotMatch(r.out, /Panel\.tsx|PaymentForm\.test\.tsx|report\.ts/);
    assert.equal(r.logged.length, 1);
    assert.match(r.logged[0], /\tfix\/x\t[0-9a-f]{9}\tok\twarn=1\tnone\trepo$/);

    f.commit('fix: leave a breakpoint', { 'src/orders/PaymentForm.tsx': 'export const x = () => { debugger; };\n' });
    r = f.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /src\/orders\/PaymentForm\.tsx: debugger statement/);
    assert.match(r.logged.at(-1), /\tfail\twarn=0\tadded-line\t/); // the commit replaced the console.log line
  } finally {
    f.done();
  }
});

test('local ship-proof gate: cold case with empty Tests sections runs no vitest', () => {
  const f = fixture();
  try {
    f.commit('fix: change clean', { 'src/clean.ts': 'export const c = 2;\n' });
    const round = f.writeRound('round-1.md', '# Intention\n1. fix c\n# Bug tests\n- (none)\n# Fix tests\n');
    const r = f.run(['--intention', round]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.calls.filter((c) => c[1] === 'vitest').length, 0);
  } finally {
    f.done();
  }
});

test('local ship-proof gate: proven Bug tests passes, unproven green_without blocks before cloud', () => {
  const f = fixture();
  try {
    f.commit('fix: change clean with real proof', {
      'src/clean.ts': 'export const c = 42;\n',
      'src/clean.test.ts': '// REQUIRE src/clean.ts HAS 42\n',
      'src/vacuous.test.ts': '// passes with or without change\n',
    });
    const goodRound = f.writeRound('round-1.md', '# Bug tests\n- src/clean.test.ts\n');
    let r = f.run(['--intention', goodRound]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /ship-proof \(Bug tests\): OK \(1\/1 proven locally\)/);

    const badRound = f.writeRound('round-1-bad.md', '# Bug tests\n- src/vacuous.test.ts\n');
    r = f.run(['--intention', badRound]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /PRE-SHIP CHECK FAILED/);
    assert.match(r.out, /NOT proven: green without the change/);
    assert.match(r.logged.at(-1), /\tfail\twarn=0\tbugproof\t/);
  } finally {
    f.done();
  }
});

test('local ship-proof gate: Fix tests parses trailing notes and blocks a comment-only fix.diff', () => {
  const f = fixture();
  try {
    f.commit('fix: round 1', { 'src/clean.ts': 'export const c = 2;\n' });
    const r1Sha = f.git('rev-parse', 'HEAD');
    // Real fix + real proof with trailing parenthetical commentary in round-2.md -> passes
    f.commit('fix: round 2 real fix', {
      'src/clean.ts': 'export const c = 99;\n',
      'src/clean.test.ts': '// REQUIRE src/clean.ts HAS 99\n',
    });
    const round2 = f.writeRound(
      'round-2.md',
      '# Fix tests\n- src/clean.test.ts (R1 P1 proven note, extra text)\n# Rejection registry\n- src/ignored.test.ts\n'
    );
    let r = f.run(['--intention', round2, '--fixed-since', r1Sha]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /ship-proof \(Fix tests\): OK \(1\/1 proven locally\)/);

    // Comment-only edit on src/ + test listed in Fix tests: the fake runner stays green without it -> blocked locally.
    const r2Sha = f.git('rev-parse', 'HEAD');
    f.commit('test: add guard test and comment tweak', {
      'src/clean.ts': 'export const c = 99; // clarified comment\n',
      'src/clean.test.ts': '// REQUIRE src/clean.ts HAS 99\n// extra comment\n',
    });
    const round3 = f.writeRound('round-3.md', '# Fix tests\n- src/clean.test.ts\n');
    r = f.run(['--intention', round3, '--fixed-since', r2Sha]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /ship-proof \(Fix tests\) failed locally/);
    assert.match(r.logged.at(-1), /\tfail\twarn=0\tfixproof\t/);
  } finally {
    f.done();
  }
});

test('local ship-proof gate: a test red only because its fixture was reverted is not proven', () => {
  for (const data of ['src/fill.fixtures.ts', 'src/m/__fixtures__/fill.json', 'scripts/fixtures/fill.json']) {
    const f = fixture();
    try {
      f.git('checkout', '-q', 'dev');
      f.commit('test: data', { [data]: '{}\n' });
      f.git('checkout', '-q', '-B', 'fix/x');
      f.commit('fix: change clean and extend the test data', {
        'src/clean.ts': 'export const c = 42;\n',
        [data]: '{ "sentToTrader": 1 }\n',
        'src/fill.test.ts': `// REQUIRE ${data} HAS sentToTrader\n`,
        'src/clean.test.ts': '// REQUIRE src/clean.ts HAS 42\n',
      });
      let r = f.run(['--intention', f.writeRound('round-1.md', '# Bug tests\n- src/fill.test.ts\n')]);
      assert.equal(r.code, 1, `${data}\n${r.out}`);
      assert.match(r.out, /NOT proven: green without the change/);
      r = f.run(['--intention', f.writeRound('round-1-real.md', '# Bug tests\n- src/clean.test.ts\n')]);
      assert.equal(r.code, 0, `${data}\n${r.out}`);
    } finally {
      f.done();
    }
  }
});

test('local ship-proof gate: empty fix.diff warns without blocking (as the cloud round does), missing --fixed-since warns', () => {
  const f = fixture();
  try {
    f.commit('fix: round 1', { 'src/clean.ts': 'export const c = 2;\n' });
    const r1Sha = f.git('rev-parse', 'HEAD');
    f.commit('test: test-only commit', { 'src/clean.test.ts': '// REQUIRE src/clean.ts HAS 2\n' });
    const round = f.writeRound('round-2.md', '# Fix tests\n- src/clean.test.ts\n');
    let r = f.run(['--intention', round, '--fixed-since', r1Sha]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /fix\.diff is empty/);

    r = f.run(['--intention', round]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /--fixed-since was not passed/);
  } finally {
    f.done();
  }
});
