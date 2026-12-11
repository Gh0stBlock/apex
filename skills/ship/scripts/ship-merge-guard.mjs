#!/usr/bin/env node
// ship-merge-guard.mjs: deterministic pre-merge gate on GitHub check runs and commit statuses for the EXACT PR head
// SHA, plus the local ship-reviewed.mjs and `merge.localChecks` scripts when --repo <worktree> is passed.
//
// It replaces a cloud smoke round after a clean merge of the base branch or a non-behaviour [S] close with a
// fail-closed check that every required CI check passed on the exact 40-character head SHA about to be merged, then
// prints the exact squash-merge command (with --match-head-commit, and --author-email when the settings name one).
//
// Usage:
//   node ship-merge-guard.mjs --pr <number> [--github-repo <owner/repo>] [--head <sha>]
//                             [--repo <worktree>] [--ledger <file>] [--base <ref>]
//                             [--allowed-base <branch>] [--require <name1,name2,...>]
//                             [--skip-local-checks] [--fixture <json-file>]
// Settings (ship-config.cjs): merge.requiredChecks, merge.requiredStatuses, merge.authorEmail, merge.allowedBase,
// merge.localChecks, commits.*, forbidEmDash, githubRepo, packageManager.
//
// Exit codes: 0 = MERGEABLE, 1 = NOT MERGEABLE, 2 = usage or API error (fail-closed).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import shipConfig from './ship-config.cjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const cfg = shipConfig.loadConfig();

const BAD_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'startup_failure',
  'stale',
]);

const CC_RE = /^(?:Revert "|(?:feat|fix|chore|refactor|perf|test|docs|style|build|ci|revert)(?:\([^)]+\))?!?: .+)/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) continue;
    const key = raw.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      out[key] = argv[++i];
    } else {
      out[key] = true;
    }
  }
  return out;
}

function inferGithubRepo(worktree) {
  if (cfg.githubRepo) return cfg.githubRepo;
  if (!worktree) return '';
  try {
    const url = execFileSync('git', ['-C', worktree, 'remote', 'get-url', cfg.remote], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const m = url.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
    if (m) return m[1];
  } catch {
    // no remote: the caller must name the repository
  }
  return '';
}

function ghJson(ghArgs) {
  const r = spawnSync('gh', ghArgs, {
    encoding: 'utf8',
    timeout: 45000,
    maxBuffer: 32 << 20,
  });
  if (r.status !== 0) {
    const err = ((r.stderr || '') + (r.stdout || '')).trim().slice(0, 400);
    throw new Error(`gh ${ghArgs.slice(0, 3).join(' ')} failed: ${err}`);
  }
  return JSON.parse(r.stdout);
}

function fetchCheckRunsPaginated(ghRepo, sha) {
  const runs = [];
  for (let page = 1; page <= 10; page += 1) {
    const data = ghJson(['api', `repos/${ghRepo}/commits/${sha}/check-runs?per_page=100&page=${page}`]);
    const batch = Array.isArray(data.check_runs) ? data.check_runs : [];
    runs.push(...batch);
    if (batch.length < 100) break;
  }
  return runs;
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function latestByKey(items, keyFn, orderFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    const prev = map.get(key);
    if (!prev || orderFn(item, prev) > 0) {
      map.set(key, item);
    }
  }
  return map;
}

function compareRuns(a, b) {
  const idA = Number(a.id || 0);
  const idB = Number(b.id || 0);
  if (idA !== idB) return idA - idB;
  const tsA = String(a.completed_at || a.started_at || '');
  const tsB = String(b.completed_at || b.started_at || '');
  return tsA.localeCompare(tsB);
}

function compareStatuses(a, b) {
  const idA = Number(a.id || 0);
  const idB = Number(b.id || 0);
  if (idA !== idB) return idA - idB;
  const tsA = String(a.updated_at || a.created_at || '');
  const tsB = String(b.updated_at || b.created_at || '');
  return tsA.localeCompare(tsB);
}

const args = parseArgs(process.argv.slice(2));
if (!args.pr && !args.fixture) {
  process.stderr.write(
    'usage: node ship-merge-guard.mjs --pr <number> [--github-repo <owner/repo>] [--head <sha>] [--repo <worktree>] [--ledger <file>] [--base <ref>] [--allowed-base <branch>] [--require <names>] [--skip-local-checks]\n'
  );
  process.exit(2);
}

const worktree = args.repo ? path.resolve(String(args.repo).replace(/^~/, os.homedir())) : null;
const ghRepo = typeof args['github-repo'] === 'string' ? args['github-repo'] : inferGithubRepo(worktree);
if (!ghRepo && !args.fixture) {
  process.stderr.write('ERROR: cannot tell the GitHub repository: pass --github-repo <owner/repo> or set githubRepo in the /ship settings\n');
  process.exit(2);
}
const allowedBase = typeof args['allowed-base'] === 'string' ? args['allowed-base'] : cfg.merge.allowedBase;
const baseRef = typeof args.base === 'string' ? args.base : `${cfg.remote}/${allowedBase}`;

let prData;
let checkRuns;
let commitStatus;

try {
  if (args.fixture) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(String(args.fixture)), 'utf8'));
    prData = raw.pr;
    checkRuns = Array.isArray(raw.check_runs) ? raw.check_runs : [];
    commitStatus = raw.status || { sha: prData?.headRefOid, statuses: [] };
  } else {
    prData = ghJson([
      'pr',
      'view',
      String(args.pr),
      '--repo',
      ghRepo,
      '--json',
      'number,title,state,isDraft,baseRefName,headRefName,headRefOid,mergeable,reviewDecision',
    ]);
    if (!prData?.headRefOid || !FULL_SHA_RE.test(prData.headRefOid)) {
      throw new Error(`PR #${args.pr} returned invalid headRefOid: ${prData?.headRefOid}`);
    }
    checkRuns = fetchCheckRunsPaginated(ghRepo, prData.headRefOid);
    commitStatus = ghJson(['api', `repos/${ghRepo}/commits/${prData.headRefOid}/status`]);
  }
} catch (err) {
  process.stderr.write(`ERROR: ${err.message}\n`);
  process.exit(2);
}

const prNum = prData?.number ?? args.pr ?? '?';
const headSha = String(prData?.headRefOid || '').toLowerCase();
const problems = [];

if (!FULL_SHA_RE.test(headSha)) {
  problems.push(`PR #${prNum} has invalid headRefOid: "${prData?.headRefOid || ''}"`);
}
if (prData?.state !== 'OPEN') {
  problems.push(`PR #${prNum} state is "${prData?.state || 'unknown'}" (must be OPEN)`);
}
if (prData?.isDraft) {
  problems.push(`PR #${prNum} is still a draft`);
}
if (prData?.baseRefName !== allowedBase) {
  problems.push(`PR #${prNum} targets "${prData?.baseRefName || 'unknown'}", refusing to merge into anything other than "${allowedBase}"`);
}
if (prData?.reviewDecision === 'CHANGES_REQUESTED') {
  problems.push(`PR #${prNum} has CHANGES_REQUESTED review`);
}
if (prData?.mergeable === 'CONFLICTING') {
  problems.push(`PR #${prNum} has merge conflicts with ${allowedBase}`);
}

// Exact expected HEAD SHA verification (--head flag).
if (typeof args.head === 'string') {
  const wanted = args.head.trim().toLowerCase();
  if (!FULL_SHA_RE.test(wanted)) {
    problems.push(`--head must be a full 40-char commit SHA (got "${args.head}")`);
  } else if (wanted !== headSha) {
    problems.push(`PR #${prNum} headRefOid ${headSha} does not match expected --head ${wanted}`);
  }
}

// Squash merge subject check: "<title> (#<number>)" must pass the commit rules of the settings.
const squashSubject = `${prData?.title || ''} (#${prNum})`;
const maxSubject = cfg.commits.subjectMaxLength;
if (maxSubject && squashSubject.length > maxSubject) {
  problems.push(`squash subject exceeds ${maxSubject} chars (${squashSubject.length}): "${squashSubject}"`);
}
if (cfg.commits.conventional && !CC_RE.test(squashSubject)) {
  problems.push(`squash subject is not Conventional Commits: "${squashSubject}"`);
}
if (cfg.forbidEmDash && squashSubject.includes('\u2014')) {
  problems.push(`squash subject contains forbidden em dash (U+2014): "${squashSubject}"`);
}

// Check runs on the EXACT headSha.
const mismatchedRuns = checkRuns.filter((r) => String(r.head_sha || '').toLowerCase() !== headSha);
if (mismatchedRuns.length > 0) {
  problems.push(
    `${mismatchedRuns.length} check run(s) belong to a different SHA than ${headSha.slice(0, 9)}: ${mismatchedRuns
      .slice(0, 5)
      .map((r) => `${r.name}@${String(r.head_sha || '').slice(0, 9)}`)
      .join(', ')}`
  );
}

const latestRuns = latestByKey(
  checkRuns.filter((r) => String(r.head_sha || '').toLowerCase() === headSha),
  (r) => `${r.name || ''}::${r.app?.slug || ''}`,
  compareRuns
);

// Also index latest run by name alone (preferring github-actions when required checks are named).
const latestByName = new Map();
for (const run of latestRuns.values()) {
  const prev = latestByName.get(run.name);
  if (!prev) {
    latestByName.set(run.name, run);
  } else if (run.app?.slug === 'github-actions' && prev.app?.slug !== 'github-actions') {
    latestByName.set(run.name, run);
  } else if (run.app?.slug === prev.app?.slug && compareRuns(run, prev) > 0) {
    latestByName.set(run.name, run);
  }
}

const requiredChecks =
  typeof args.require === 'string'
    ? args.require
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : cfg.merge.requiredChecks || [];

if (latestRuns.size === 0) {
  problems.push(`no GitHub check runs found for exact SHA ${headSha.slice(0, 9)} (cold/untriggered CI)`);
}

const passedRequired = [];
for (const name of requiredChecks) {
  const run = latestByName.get(name);
  if (!run) {
    problems.push(`missing required check run "${name}" on SHA ${headSha.slice(0, 9)}`);
  } else if (run.status !== 'completed') {
    problems.push(`required check run "${name}" is still ${run.status} on SHA ${headSha.slice(0, 9)}`);
  } else if (run.conclusion !== 'success') {
    problems.push(`required check run "${name}" concluded "${run.conclusion}" on SHA ${headSha.slice(0, 9)}`);
  } else {
    passedRequired.push(name);
  }
}

// Fail on any non-required GitHub Actions check that is pending or failed, or any failing third-party check run.
for (const run of latestRuns.values()) {
  if (requiredChecks.includes(run.name)) continue;
  const isGha = run.app?.slug === 'github-actions';
  if (isGha && run.status !== 'completed') {
    problems.push(`check run "${run.name}" (github-actions) is still ${run.status} on SHA ${headSha.slice(0, 9)}`);
  } else if (run.status === 'completed' && BAD_CONCLUSIONS.has(String(run.conclusion || '').toLowerCase())) {
    problems.push(`check run "${run.name}" (${run.app?.slug || 'unknown'}) concluded "${run.conclusion}" on SHA ${headSha.slice(0, 9)}`);
  }
}

// Commit statuses on the EXACT headSha (for example a deployment preview): any failing or pending one blocks, and every
// context of `merge.requiredStatuses` must be there and green.
if (commitStatus?.sha && String(commitStatus.sha).toLowerCase() !== headSha) {
  problems.push(`commit status payload SHA ${String(commitStatus.sha).slice(0, 9)} does not match ${headSha.slice(0, 9)}`);
} else {
  const latestStatuses = latestByKey(
    Array.isArray(commitStatus?.statuses) ? commitStatus.statuses : [],
    (s) => s.context || '',
    compareStatuses
  );
  for (const st of latestStatuses.values()) {
    if (st.state === 'failure' || st.state === 'error') {
      problems.push(`commit status "${st.context}" is ${st.state} on SHA ${headSha.slice(0, 9)}${st.description ? `: ${st.description}` : ''}`);
    } else if (st.state === 'pending') {
      problems.push(`commit status "${st.context}" is still pending on SHA ${headSha.slice(0, 9)}`);
    }
  }
  for (const context of cfg.merge.requiredStatuses || []) {
    const st = latestStatuses.get(context);
    if (!st) {
      problems.push(`missing required commit status "${context}" on SHA ${headSha.slice(0, 9)}`);
    } else if (st.state !== 'success' && st.state !== 'failure' && st.state !== 'error' && st.state !== 'pending') {
      problems.push(`required commit status "${context}" is "${st.state}" on SHA ${headSha.slice(0, 9)}`);
    }
  }
}

// Optional local worktree checks: HEAD match, ship-reviewed.mjs READY, and each `merge.localChecks` script (checks the
// CI does not run, `{ script, when }`: run when a changed file matches `when` and package.json has the script).
if (worktree) {
  const git = (...a) => execFileSync('git', ['-C', worktree, ...a], { encoding: 'utf8', maxBuffer: 64 << 20 }).trim();
  let localHead = '';
  try {
    localHead = git('rev-parse', 'HEAD').toLowerCase();
  } catch (err) {
    problems.push(`cannot read local git HEAD in ${worktree}: ${err.message}`);
  }
  if (localHead && FULL_SHA_RE.test(headSha) && localHead !== headSha) {
    problems.push(`local worktree HEAD ${localHead.slice(0, 9)} does not match PR headRefOid ${headSha.slice(0, 9)}`);
  }

  const reviewedArgs = [path.join(HERE, 'ship-reviewed.mjs'), '--repo', worktree, '--base', baseRef];
  if (FULL_SHA_RE.test(headSha)) reviewedArgs.push('--head', headSha);
  if (typeof args.ledger === 'string') reviewedArgs.push('--ledger', args.ledger);
  if (prData?.headRefName) reviewedArgs.push('--branch', prData.headRefName);
  const revRes = spawnSync(process.execPath, reviewedArgs, { encoding: 'utf8', timeout: 60000, maxBuffer: 16 << 20 });
  if (revRes.status !== 0) {
    const out = ((revRes.stdout || '') + (revRes.stderr || '')).trim().replace(/\n/g, ' | ');
    problems.push(`ship-reviewed.mjs is NOT READY: ${out}`);
  }

  const localChecks = cfg.merge.localChecks || [];
  if (!args['skip-local-checks'] && localHead === headSha && localChecks.length) {
    const pkgPath = path.join(worktree, 'package.json');
    const scripts = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')).scripts || {} : {};
    let changed = null;
    try {
      const mb = git('merge-base', headSha, baseRef);
      changed = git('diff', '--name-only', mb, headSha).split('\n').filter(Boolean);
    } catch {
      changed = null; // fail closed: run every local check when the merge-base lookup fails
    }
    for (const check of localChecks) {
      if (!scripts[check.script]) continue;
      const when = check.when ? new RegExp(check.when) : null;
      if (changed && when && !changed.some((f) => when.test(f))) continue;
      const res = spawnSync(cfg.packageManager, ['run', check.script], {
        cwd: worktree,
        encoding: 'utf8',
        env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
        timeout: 120000,
        maxBuffer: 16 << 20,
      });
      if (res.status !== 0) {
        const out = ((res.stdout || '') + (res.stderr || '')).trim().split('\n').slice(-10).join('\n');
        problems.push(`local ${check.script} failed:\n${out}`);
      }
    }
  }
}

if (problems.length > 0) {
  process.stdout.write(
    [`NOT MERGEABLE: ${ghRepo}#${prNum} at ${headSha.slice(0, 9) || 'unknown'}`, ...problems.map((p) => `- ${p}`)].join('\n') +
      '\n'
  );
  process.exit(1);
}

const mergeCmd = [
  'gh pr merge',
  String(prNum),
  '--repo',
  ghRepo,
  '--squash',
  ...(cfg.merge.authorEmail ? [`--author-email ${shellQuote(cfg.merge.authorEmail)}`] : []),
  '--match-head-commit',
  headSha,
  '--subject',
  shellQuote(squashSubject),
  '--body ""',
].join(' ');

const checkSummary = requiredChecks.length
  ? `${passedRequired.length}/${requiredChecks.length} required passed (${passedRequired.join(', ')})`
  : `${latestRuns.size} check run(s) passed`;

process.stdout.write(
  [
    `MERGEABLE: ${ghRepo}#${prNum} -> ${allowedBase} at ${headSha}`,
    `- checks on exact SHA: ${checkSummary}`,
    ...(worktree ? ['- local ship-reviewed.mjs: READY'] : []),
    `- merge command: ${mergeCmd}`,
  ].join('\n') + '\n'
);
process.exit(0);
