// Run: node --test scripts/risk-grade.test.mjs
// Fixture git repositories in a temp dir with a temporary settings file (SHIP_CONFIG); no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'risk-grade.mjs');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-grade-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const settings = path.join(dir, 'ship.json');
  fs.writeFileSync(
    settings,
    JSON.stringify({
      stateDir: path.join(dir, 'state'),
      riskGrade: { zones: { C: ['^src/payments/'], B: ['^src/api/'] } },
    })
  );
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (msg, files, remove = []) => {
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), text);
    }
    for (const f of remove) git('rm', '-q', f);
    git('add', '-A');
    git('commit', '-q', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'dev');
  git('config', 'user.email', 'you@example.com');
  git('config', 'user.name', 'Test');
  commit('chore: init', {
    'package.json': JSON.stringify({ dependencies: { left: '1.0.0' } }),
    'src/ui/a.ts': 'export const a = 1;\n',
    'src/ui/a.test.ts': "import { a } from './a';\ntest('a', () => expect(a).toBe(1));\n",
    'src/ui/b.test.ts': "test('b', () => expect(1).toBe(1));\n",
    'docs/x.md': '# x\n',
  });
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git('checkout', '-q', '-b', 'feat/x');
  const run = (extra = []) => {
    const r = spawnSync('node', [SCRIPT, '--repo', repo, '--json', path.join(dir, 'grade.json'), ...extra], {
      encoding: 'utf8',
      env: { ...process.env, SHIP_CONFIG: settings },
    });
    const json = r.status === 0 ? JSON.parse(fs.readFileSync(path.join(dir, 'grade.json'), 'utf8')) : null;
    return { code: r.status, out: r.stdout + r.stderr, json };
  };
  return { git, commit, run, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('cold case: nothing changed, or docs only, is grade A with no block', () => {
  const f = fixture();
  try {
    let r = f.run();
    assert.equal(r.code, 0, r.out);
    assert.equal(r.json.grade, 'A');
    f.commit('docs: explain', { 'docs/x.md': '# x\n\n' + 'long line\n'.repeat(500) });
    r = f.run();
    assert.equal(r.json.grade, 'A', r.out);
    assert.match(r.out, /^## Risk grade: A, quick merge/);
    assert.deepEqual(r.json.blocking, []);
  } finally {
    f.done();
  }
});

test('zone decides: a payments file is C, an api file is B, by the configured patterns', () => {
  const f = fixture();
  try {
    f.commit('feat: api', { 'src/api/client.ts': 'export const c = 1;\n' });
    let r = f.run();
    assert.equal(r.json.grade, 'B', r.out);
    f.commit('feat: refund', { 'src/payments/refund.ts': 'export const r = 1;\n' });
    r = f.run();
    assert.equal(r.json.grade, 'C', r.out);
    assert.match(r.out, /\| Zone \| C \| money or irreversible actions: `src\/payments\/refund\.ts` \|/);
  } finally {
    f.done();
  }
});

test('size: more than the A limits is B, more than the B limits is C, tests excluded', () => {
  const f = fixture();
  try {
    f.commit('feat: four files', Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`src/ui/f${i}.ts`, `export const v${i} = ${i};\n`])));
    assert.equal(f.run().json.grade, 'B');
    f.commit('feat: many files', Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`src/ui/g${i}.ts`, `export const w${i} = ${i};\n`])));
    assert.equal(f.run().json.grade, 'C');
  } finally {
    f.done();
  }
});

test('old tests: an edit is named, a deletion or an added skip blocks, a kept rename is no change', () => {
  const f = fixture();
  try {
    f.git('mv', 'src/ui/b.test.ts', 'src/ui/b.test.tsx');
    f.git('commit', '-q', '-m', 'test: move b');
    let r = f.run();
    assert.deepEqual(r.json.changedTests, [], r.out);
    f.commit('test: loosen a', { 'src/ui/a.test.ts': "import { a } from './a';\ntest('a', () => expect(a).toBeDefined());\n" });
    r = f.run();
    assert.deepEqual(r.json.changedTests, ['src/ui/a.test.ts']);
    assert.equal(r.json.grade, 'B');
    f.commit('test: skip b', { 'src/ui/b.test.tsx': "test.skip('b', () => expect(1).toBe(1));\n" });
    r = f.run();
    assert.equal(r.json.grade, 'C');
    assert.match(r.json.blocking.join('\n'), /adds a skip, only or todo in `src\/ui\/b\.test\.tsx`/);
    f.commit('test: drop a', {}, ['src/ui/a.test.ts']);
    r = f.run();
    assert.match(r.json.blocking.join('\n'), /deletes `src\/ui\/a\.test\.ts`/);
  } finally {
    f.done();
  }
});

test('to justify: a new dependency, a config file, an env read and a network call; a trailer blocks', () => {
  const f = fixture();
  try {
    f.commit('feat: remote config', {
      'package.json': JSON.stringify({ dependencies: { left: '1.0.0', right: '2.0.0' } }),
      'vite.config.ts': 'export default {};\n',
      'src/ui/remote.ts': "export const url = process.env.REMOTE_URL;\nexport const load = () => fetch('https://example.com/x');\n",
    });
    let r = f.run();
    const justify = r.json.justify.join('\n');
    assert.match(justify, /new dependency `right` in `package\.json`/);
    assert.match(justify, /config file changed: `vite\.config\.ts`/);
    assert.match(justify, /new environment variable read in `src\/ui\/remote\.ts`/);
    assert.match(justify, /new URL or network call in `src\/ui\/remote\.ts`/);
    assert.deepEqual(r.json.blocking, []);
    f.commit('fix: tweak\n\nCo-Authored-By: someone <you@example.com>', { 'src/ui/a.ts': 'export const a = 2;\n' });
    r = f.run();
    assert.match(r.json.blocking.join('\n'), /attribution trailer/);
  } finally {
    f.done();
  }
});

test('stacked: a branch on an unmerged parent takes the zone of the whole stack as its floor', () => {
  const f = fixture();
  try {
    const parent = f.commit('feat: payments parent', { 'src/payments/pay.ts': 'export const p = 1;\n' });
    f.git('checkout', '-q', '-b', 'feat/child');
    f.commit('feat: child screen', { 'src/ui/screen.ts': 'export const s = 1;\n' });
    const r = f.run(['--base', parent]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.json.criteria.find((c) => c.name === 'Zone').level, 'A');
    assert.equal(r.json.criteria.find((c) => c.name === 'Stacked').level, 'C');
    assert.equal(r.json.grade, 'C');
  } finally {
    f.done();
  }
});
