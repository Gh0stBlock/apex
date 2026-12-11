// Run: node --test scripts/ship-merge-guard.test.mjs
// Offline fixture tests for ship-merge-guard.mjs: no GitHub API calls, no network, a temporary settings file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ship-merge-guard.mjs');
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

const REQUIRED = [
  'type-check, lint',
  'unit tests (1/4)',
  'unit tests (2/4)',
  'unit tests (3/4)',
  'unit tests (4/4)',
];
const SETTINGS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-guard-settings-'));
const SETTINGS = path.join(SETTINGS_DIR, 'ship.json');
fs.writeFileSync(
  SETTINGS,
  JSON.stringify({
    stateDir: path.join(SETTINGS_DIR, 'state'),
    githubRepo: 'acme/widgets',
    forbidEmDash: true,
    merge: {
      requiredChecks: REQUIRED,
      requiredStatuses: ['Preview'],
      authorEmail: 'you@example.com',
      localChecks: [{ script: 'i18n:check', when: '^src/locales/|\\.(ts|tsx)$' }],
    },
  })
);
process.on('exit', () => fs.rmSync(SETTINGS_DIR, { recursive: true, force: true }));

function makeGreenPayload(headSha = SHA, overrides = {}) {
  return {
    pr: {
      number: 735,
      title: 'fix(cart): tighten merge guard checks',
      state: 'OPEN',
      isDraft: false,
      baseRefName: 'dev',
      headRefName: 'fix/merge-guard',
      headRefOid: headSha,
      mergeable: 'MERGEABLE',
      reviewDecision: '',
      ...(overrides.pr || {}),
    },
    check_runs:
      overrides.check_runs ??
      REQUIRED.map((name, idx) => ({
        id: 100 + idx,
        name,
        head_sha: headSha,
        status: 'completed',
        conclusion: 'success',
        app: { slug: 'github-actions' },
      })),
    status: overrides.status ?? {
      sha: headSha,
      statuses: [{ id: 1, context: 'Preview', state: 'success' }],
    },
  };
}

function runGuard(payload, extraArgs = [], env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-guard-'));
  try {
    const fixturePath = path.join(dir, 'fixture.json');
    fs.writeFileSync(fixturePath, JSON.stringify(payload));
    const r = spawnSync('node', [SCRIPT, '--fixture', fixturePath, ...extraArgs], {
      encoding: 'utf8',
      env: { ...process.env, SHIP_CONFIG: SETTINGS, ...env },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('cold state: zero check runs on the PR HEAD SHA is NOT MERGEABLE', () => {
  const r = runGuard(makeGreenPayload(SHA, { check_runs: [] }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /NOT MERGEABLE/);
  assert.match(r.out, /no GitHub check runs found/);
});

test('all 5 required CI checks green on exact SHA -> MERGEABLE with exact --match-head-commit command', () => {
  const r = runGuard(makeGreenPayload(), ['--head', SHA]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^MERGEABLE: acme\/widgets#735 -> dev at a{40}/);
  assert.match(r.out, /5\/5 required passed/);
  assert.match(r.out, new RegExp(`--match-head-commit ${SHA}`));
  assert.match(r.out, /--author-email 'you@example\.com'/);
});

test('missing or pending or failed required check shard blocks merge', () => {
  const base = makeGreenPayload();
  // Missing shard 4/4
  let r = runGuard({ ...base, check_runs: base.check_runs.slice(0, 4) });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /missing required check run "unit tests \(4\/4\)"/);

  // Pending shard 3/4
  const pending = makeGreenPayload();
  pending.check_runs[3].status = 'in_progress';
  pending.check_runs[3].conclusion = null;
  r = runGuard(pending);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is still in_progress/);

  // Failed shard 2/4
  const failed = makeGreenPayload();
  failed.check_runs[2].conclusion = 'failure';
  r = runGuard(failed);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /concluded "failure"/);
});

test('reruns use latest check run by id: older fail + newer success passes; older success + newer fail blocks', () => {
  const passAfterFail = makeGreenPayload();
  passAfterFail.check_runs.unshift({
    id: 50,
    name: 'unit tests (1/4)',
    head_sha: SHA,
    status: 'completed',
    conclusion: 'failure',
    app: { slug: 'github-actions' },
  });
  let r = runGuard(passAfterFail);
  assert.equal(r.code, 0, r.out);

  const failAfterPass = makeGreenPayload();
  failAfterPass.check_runs.push({
    id: 999,
    name: 'unit tests (1/4)',
    head_sha: SHA,
    status: 'completed',
    conclusion: 'failure',
    app: { slug: 'github-actions' },
  });
  r = runGuard(failAfterPass);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /unit tests \(1\/4\).*concluded "failure"/);
});

test('mismatched check_run head_sha or --head argument blocks merge', () => {
  const stale = makeGreenPayload();
  stale.check_runs[0].head_sha = OTHER_SHA;
  let r = runGuard(stale);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /different SHA/);

  r = runGuard(makeGreenPayload(), ['--head', OTHER_SHA]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /does not match expected --head/);
});

test('refuses merging into main, draft, closed, CHANGES_REQUESTED, CONFLICTING, or bad squash subject', () => {
  for (const [label, prOverride, pattern] of [
    ['main base', { baseRefName: 'main' }, /refusing to merge into anything other than "dev"/],
    ['draft', { isDraft: true }, /still a draft/],
    ['closed', { state: 'MERGED' }, /state is "MERGED"/],
    ['changes requested', { reviewDecision: 'CHANGES_REQUESTED' }, /CHANGES_REQUESTED/],
    ['conflicting', { mergeable: 'CONFLICTING' }, /merge conflicts/],
    ['subject >100', { title: 'fix: ' + 'x'.repeat(100) }, /exceeds 100 chars/],
    ['non-CC title', { title: 'Update something' }, /not Conventional Commits/],
    ['em dash title', { title: 'fix: bad \u2014 dash' }, /em dash/],
  ]) {
    const r = runGuard(makeGreenPayload(SHA, { pr: prOverride }));
    assert.equal(r.code, 1, `${label} must fail:\n${r.out}`);
    assert.match(r.out, pattern, label);
  }
});

test('failing, pending or missing deployment commit status blocks merge', () => {
  let r = runGuard(
    makeGreenPayload(SHA, {
      status: { sha: SHA, statuses: [{ id: 1, context: 'Preview', state: 'failure', description: 'Author rejected' }] },
    })
  );
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /commit status "Preview" is failure/);

  r = runGuard(
    makeGreenPayload(SHA, {
      status: { sha: SHA, statuses: [{ id: 1, context: 'Preview', state: 'pending' }] },
    })
  );
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /commit status "Preview" is still pending/);

  r = runGuard(makeGreenPayload(SHA, { status: { sha: SHA, statuses: [] } }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /missing required commit status "Preview"/);
});

test('cold case without settings: no required check is assumed, a repository must be named, no author email is added', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-guard-bare-'));
  try {
    const bare = path.join(dir, 'ship.json');
    fs.writeFileSync(bare, JSON.stringify({ stateDir: path.join(dir, 'state') }));
    const r = runGuard(makeGreenPayload(), ['--github-repo', 'acme/widgets'], { SHIP_CONFIG: bare });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /5 check run\(s\) passed/);
    assert.doesNotMatch(r.out, /--author-email/);
    const missing = spawnSync('node', [SCRIPT, '--pr', '1'], { encoding: 'utf8', env: { ...process.env, SHIP_CONFIG: bare } });
    assert.equal(missing.status, 2, missing.stdout + missing.stderr);
    assert.match(missing.stderr, /cannot tell the GitHub repository/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('local --repo integration checks HEAD match, ship-reviewed.mjs READY, and a local check script', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-repo-'));
  const repo = path.join(dir, 'work');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (msg, files) => {
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '-q', '-b', 'dev');
    git('config', 'user.email', 'you@example.com');
    git('config', 'user.name', 'Test');
    commit('chore: init', {
      'package.json': JSON.stringify({ scripts: { 'i18n:check': 'echo ok' } }),
      'src/a.ts': 'export const a = 1;\n',
    });
    git('checkout', '-q', '-b', 'fix/merge-guard');
    const r1Sha = commit('fix: change a', { 'src/a.ts': 'export const a = 2; // old\n' });
    const headSha = commit('docs: clarify comment', { 'src/a.ts': 'export const a = 2; // new\n' });

    const ledger = path.join(dir, 'ledger.tsv');
    fs.writeFileSync(
      ledger,
      [
        'date\tbranch\taccount\tround\tcloud_session\tledger',
        ['2026-12-06', 'fix/merge-guard', 'cli', '1', 'cse_1', 'grade=C', 'gates=pass', 'bugproof=0/0', 'fixproof=0/0', 'important=1', 'bm=0', 's=1', 'nits=0', 'rejected=0', 'preexisting=0', 'scope=full', 'verdict=non-empty', 'models=opus-xhigh', r1Sha.slice(0, 9)].join('\t'),
      ].join('\n') + '\n'
    );

    // Fake pnpm that passes or fails based on env FAKE_I18N_FAIL
    fs.writeFileSync(
      path.join(bin, 'pnpm'),
      '#!/bin/sh\nif [ "$FAKE_I18N_FAIL" = "1" ]; then echo "missing locale key" >&2; exit 1; fi\nexit 0\n',
      { mode: 0o755 }
    );

    const payload = makeGreenPayload(headSha);
    const common = ['--repo', repo, '--base', 'dev', '--ledger', ledger, '--github-repo', 'acme/widgets'];
    const envOk = { PATH: `${bin}:${process.env.PATH}` };

    // Comment-only close after a bm=0 round + green CI + green local check -> MERGEABLE.
    let r = runGuard(payload, common, envOk);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /local ship-reviewed\.mjs: READY/);

    // A failing local check blocks the merge even when GitHub CI is green.
    r = runGuard(payload, common, { ...envOk, FAKE_I18N_FAIL: '1' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /local i18n:check failed/);

    // Local HEAD ahead of the PR headRefOid blocks the merge.
    commit('fix: unpushed code', { 'src/a.ts': 'export const a = 3;\n' });
    r = runGuard(payload, common, envOk);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /does not match PR headRefOid/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
