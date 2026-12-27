#!/usr/bin/env node
// ship-merge-guard.mjs: deterministic pre-merge gate on GitHub check runs and commit statuses for the EXACT PR head
// SHA, plus the local ship-reviewed.mjs and `merge.localChecks` scripts when --repo <worktree> is passed.
//
// It replaces a cloud smoke round after a clean merge of the base branch or a non-behaviour [S] close with a
// fail-closed check that every required CI check passed on the exact 40-character head SHA about to be merged, then
// prints the exact squash-merge command (with --match-head-commit, and --author-email when the settings name one).
//
// It also refuses a PR whose green CI ran before other commits of the base changed the same files (merge.recheckOverlap):
// two PRs green on their own can break the base together, and every PR opened after them is then red. Replay of 280 real
// merges: this rule refuses 3% of them, "always up to date with the base" 31%.
//
// Usage:
//   node ship-merge-guard.mjs --pr <number> [--github-repo <owner/repo>] [--head <sha>]
//                             [--repo <worktree>] [--ledger <file>] [--base <ref>]
//                             [--allowed-base <branch>] [--require <name1,name2,...>]
//                             [--grade <A|B|C>] [--skip-local-checks] [--fixture <json-file>]
// Settings (ship-config.cjs): merge.requiredChecks, merge.requiredStatuses, merge.authorEmail, merge.allowedBase,
// merge.localChecks, merge.recheckOverlap, commits.*, nonBehaviourPaths, forbidEmDash, githubRepo, remote, packageManager.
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
const RISK_GRADE_HEADER_RE = /\brisk[ _-]+grade\b[\s:*_`-]*([abc])\b/gi;

// A Grade C PR must declare "Risk grade: C" within the first 90 chars of its body (never downgraded by hand).
function checkGradeCHeader(body) {
  if (typeof body !== 'string') {
    return 'PR body is missing; Grade C PRs must start with "Risk grade: C" within the first 90 characters (protocol.md)';
  }
  const header = body.slice(0, 90);
  const marks = new Set([...header.matchAll(RISK_GRADE_HEADER_RE)].map((m) => m[1].toUpperCase()));
  if (marks.size === 1 && marks.has('C')) return null;
  if (marks.size > 0) {
    return `PR body header declares Risk grade ${[...marks].sort().join('/')} instead of reviewed Grade C (first 90 chars must declare "Risk grade: C", never downgraded)`;
  }
  return 'Grade C PR body must start with "Risk grade: C" within the first 90 characters (protocol.md)';
}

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

function ghText(ghArgs) {
  const r = spawnSync('gh', ghArgs, {
    encoding: 'utf8',
    timeout: 45000,
    maxBuffer: 32 << 20,
  });
  if (r.status !== 0) {
    const err = ((r.stderr || '') + (r.stdout || '')).trim().slice(0, 400);
    throw new Error(`gh ${ghArgs.slice(0, 3).join(' ')} failed: ${err}`);
  }
  return r.stdout;
}

const ghJson = (ghArgs) => JSON.parse(ghText(ghArgs));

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

// What the overlap check reads from GitHub. A --fixture file gives the same answers under `job_logs`, `compare` and `files`.
const liveBase = (ghRepo, pr) => ({
  jobLog: (job) => ghText(['api', '--allow-escape-sequences', `repos/${ghRepo}/actions/jobs/${job}/logs`]),
  compare: (from, to) => ghJson(['api', `repos/${ghRepo}/compare/${from}...${to}`]),
  prFiles: () => {
    const files = [];
    for (let page = 1; page <= 30; page += 1) {
      const batch = ghJson(['api', `repos/${ghRepo}/pulls/${pr}/files?per_page=100&page=${page}`]);
      files.push(...batch);
      if (batch.length < 100) break;
    }
    return files;
  },
});
const fixtureBase = (raw) => {
  const read = (value, name) => {
    if (value === undefined) throw new Error(`the fixture has no ${name}`);
    return value;
  };
  return {
    jobLog: (job) => read(raw.job_logs?.[job], `job_logs.${job}`),
    compare: (from, to) => read(raw.compare?.[`${from}...${to}`], `compare.${from}...${to}`),
    prFiles: () => read(raw.files, 'files'),
  };
};

const COMPARE_FILE_LIMIT = 300; // GitHub lists no more files than that in a comparison
const nonBehaviour = (cfg.nonBehaviourPaths || []).map((p) => new RegExp(p)); // as in ship-reviewed.mjs
const isNonCodePath = (f) => nonBehaviour.some((re) => re.test(f));
const codePaths = (files) =>
  new Set(files.flatMap((f) => [f.filename, f.previous_filename]).filter((f) => f && !isNonCodePath(f)));

// The commits of the base that CI merged the PR into. A pull_request run tests a merge of the head into the base as it was
// when the run was created, and a re-run keeps that same merge: only the checkout line of the job's log names it.
function testedBases(github, runs, headSha, base) {
  const jobs = new Map(); // one job per workflow run: its jobs all test the same merge
  for (const run of runs) {
    const m = String(run.details_url || '').match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
    if (!m) throw new Error(`check run "${run.name}" has no GitHub Actions job link`);
    if (!jobs.has(m[1])) jobs.set(m[1], m[2]);
  }
  const bases = new Set();
  for (const job of jobs.values()) {
    const m = github.jobLog(job).match(/\bMerge ([0-9a-f]{40}) into ([0-9a-f]{40})\b/);
    // No such line: CI tested the head alone, so what it knows of the base is what the branch holds of it.
    const sha = m && m[1] === headSha ? m[2] : github.compare(base, headSha).merge_base_commit?.sha;
    if (!FULL_SHA_RE.test(sha || '')) throw new Error(`cannot tell which commit of ${base} CI tested`);
    bases.add(sha);
  }
  return [...bases];
}

// One refusal when commits landed on the base since CI tested the PR, on files the PR changes too.
function overlapProblem(github, runs, headSha, base, pr) {
  const fix =
    `Merge ${cfg.remote}/${base} into the branch, push and wait for CI. ` +
    `Without conflict, "gh pr close ${pr} && gh pr reopen ${pr}" also does it: CI then tests the same reviewed commit with today's ${base}`;
  let own;
  for (const tested of testedBases(github, runs, headSha, base)) {
    const landed = github.compare(tested, base);
    if (landed.status === 'identical') continue;
    const since = `since CI tested this PR with ${base} at ${tested.slice(0, 9)}`;
    if (landed.status !== 'ahead') return `${base} was rewritten ${since}. ${fix}`;
    if (!Array.isArray(landed.files)) throw new Error(`GitHub gave no file list for ${tested.slice(0, 9)}...${base}`);
    if (landed.files.length >= COMPARE_FILE_LIMIT) return `too many files changed on ${base} to compare ${since}. ${fix}`;
    own ??= codePaths(github.prFiles());
    const both = [...codePaths(landed.files)].filter((f) => own.has(f)).sort();
    if (both.length) {
      const more = both.length > 5 ? ` and ${both.length - 5} more` : '';
      return `${landed.total_commits} commit(s) landed on ${base} ${since}, and they change files this PR changes too: ${both.slice(0, 5).join(', ')}${more}. ${fix}`;
    }
  }
  return null;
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
    'usage: node ship-merge-guard.mjs --pr <number> [--github-repo <owner/repo>] [--head <sha>] [--repo <worktree>] [--ledger <file>] [--base <ref>] [--allowed-base <branch>] [--require <names>] [--grade <A|B|C>] [--skip-local-checks]\n'
  );
  process.exit(2);
}

let explicitGrade = null;
if (args.grade !== undefined) {
  const g = typeof args.grade === 'string' ? args.grade.trim().toUpperCase() : '';
  if (!/^[ABC]$/.test(g)) {
    process.stderr.write(`ERROR: --grade must be A, B, or C (got "${args.grade}")\n`);
    process.exit(2);
  }
  explicitGrade = g;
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
let github;

try {
  if (args.fixture) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(String(args.fixture)), 'utf8'));
    prData = raw.pr;
    checkRuns = Array.isArray(raw.check_runs) ? raw.check_runs : [];
    commitStatus = raw.status || { sha: prData?.headRefOid, statuses: [] };
    github = fixtureBase(raw);
  } else {
    prData = ghJson([
      'pr',
      'view',
      String(args.pr),
      '--repo',
      ghRepo,
      '--json',
      'number,title,body,state,isDraft,baseRefName,headRefName,headRefOid,mergeable,reviewDecision',
    ]);
    if (!prData?.headRefOid || !FULL_SHA_RE.test(prData.headRefOid)) {
      throw new Error(`PR #${args.pr} returned invalid headRefOid: ${prData?.headRefOid}`);
    }
    checkRuns = fetchCheckRunsPaginated(ghRepo, prData.headRefOid);
    commitStatus = ghJson(['api', `repos/${ghRepo}/commits/${prData.headRefOid}/status`]);
    github = liveBase(ghRepo, args.pr);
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

// Green, but against which base? Only asked when CI passed: a red or missing check makes it run again anyway. The runs
// asked are the required checks, or without any in the settings every GitHub Actions check run; other CI systems are not read.
const ciRuns = (requiredChecks.length ? requiredChecks.map((name) => latestByName.get(name)) : [...latestRuns.values()]).filter(
  (run) => run?.app?.slug === 'github-actions'
);
const ciPassed = ciRuns.every((run) => run.status === 'completed' && !BAD_CONCLUSIONS.has(String(run.conclusion || '').toLowerCase()));
if (cfg.merge.recheckOverlap && ciRuns.length > 0 && ciPassed && passedRequired.length === requiredChecks.length && prData?.baseRefName === allowedBase) {
  try {
    const problem = overlapProblem(github, ciRuns, headSha, allowedBase, prNum);
    if (problem) problems.push(problem);
  } catch (err) {
    process.stderr.write(`ERROR: cannot check what landed on ${allowedBase} since CI ran: ${err.message}\n`);
    process.exit(2);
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

let reviewedGrade = null;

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
  } else {
    const gm = String(revRes.stdout || '').match(/^- review grade:\s*([ABC])\b/m);
    if (gm) reviewedGrade = gm[1];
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

const effectiveGrade = explicitGrade === 'C' || reviewedGrade === 'C' ? 'C' : (explicitGrade || reviewedGrade);
if (effectiveGrade === 'C') {
  const gradeErr = checkGradeCHeader(prData?.body);
  if (gradeErr) problems.push(gradeErr);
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
    ...(effectiveGrade === 'C' ? ['- PR body header: Risk grade C confirmed'] : []),
    `- merge command: ${mergeCmd}`,
  ].join('\n') + '\n'
);
process.exit(0);
