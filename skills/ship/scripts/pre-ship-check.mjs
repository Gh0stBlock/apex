#!/usr/bin/env node
// pre-ship-check.mjs: fast local pre-flight before spending a cloud round. Catches deterministic failures on the
// local machine without running the whole test suite. Both cloud launchers run it before every review round.
//   1. Commit messages on BASE..HEAD: subject length and Conventional Commits, no attribution trailer, and (with
//      `forbidEmDash`) no em dash (U+2014).
//   2. Added diff lines: no em dash (with `forbidEmDash`), and every rule of `preflight.addedLineRules`
//      (`{ pattern, files?, excludeFiles?, message, level: "error" | "warn" }`; a warning never blocks).
//   3. Targeted repo checks on changed files only: each `preflight.packageScripts` entry (`{ script, when }`, run
//      when a changed file matches `when` and package.json has the script), eslint --quiet on the changed files
//      matching `preflight.lintPattern` in batches of 40 (never skipped on a large PR), and prettier --check on the
//      changed files, failing only files that were formatted on the base: an edit to a file that was already
//      unformatted is not the branch's fault, but a branch must not unformat a file.
//   4. Local ship-proof.mjs gate when --intention <round-file> lists "Bug tests" or "Fix tests" (the latter with
//      --fixed-since): refuses to launch a cloud round when a listed test does not prove red-without / green-with.
//   5. Appends one TSV summary line to <stateDir>/runs/preflight.tsv (PRE_SHIP_LOG overrides it, /dev/null disables).
//
// Usage: node pre-ship-check.mjs --repo <worktree> --base <sha-or-ref> [--intention <round-file>] [--fixed-since <sha>]
// Settings: ship-config.cjs (SHIP_CONFIG or ~/.ship/config.json).

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import shipConfig from './ship-config.cjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = shipConfig.loadConfig();
const args = parseArgs(process.argv.slice(2));
const repo = path.resolve(args.repo || process.cwd());
const base = args.base || cfg.baseRef;
const pm = cfg.packageManager;

const git = (...a) =>
  execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 64 << 20 }).trim();

const errors = [];
const categories = new Set();
const warnings = [];
const fail = (cat, msg) => {
  categories.add(cat);
  errors.push(msg);
};

// 1. Commit messages on base..HEAD
const revList = git('rev-list', `${base}..HEAD`).split('\n').filter(Boolean);
const CC_RE = /^(Merge |Revert "|(?:feat|fix|chore|refactor|perf|test|docs|style|build|ci|revert)(?:\([^)]+\))?!?: .+)/;
const maxSubject = cfg.commits.subjectMaxLength;
for (const sha of revList) {
  const short = sha.slice(0, 9);
  const subject = git('log', '-1', '--format=%s', sha);
  const body = git('log', '-1', '--format=%B', sha);
  if (maxSubject && subject.length > maxSubject && !subject.startsWith('Merge ')) {
    fail('commit-header', `commit ${short}: subject exceeds ${maxSubject} chars (${subject.length}): "${subject}"`);
  }
  if (cfg.commits.conventional && !CC_RE.test(subject)) {
    fail('commit-cc', `commit ${short}: subject is not Conventional Commits: "${subject}"`);
  }
  if (cfg.commits.forbidTrailers && /Co-Authored-By:|Generated with \[?Claude|🤖 Generated/i.test(body)) {
    fail('commit-trailer', `commit ${short}: contains a forbidden attribution trailer`);
  }
  if (cfg.forbidEmDash && body.includes('\u2014')) {
    fail('em-dash', `commit ${short}: commit message contains an em dash (U+2014)`);
  }
}

// 2. Added lines of the diff against the base
const rules = (cfg.preflight.addedLineRules || []).map((r) => ({
  re: new RegExp(r.pattern),
  files: r.files ? new RegExp(r.files) : null,
  excludeFiles: r.excludeFiles ? new RegExp(r.excludeFiles) : null,
  message: r.message || `added line matches ${r.pattern}`,
  warn: r.level === 'warn',
}));
const scanExclude = (cfg.preflight.scanExclude || []).map((p) => `:(exclude)${p}`);
const diff = git('diff', '--unified=0', base, '--', '.', ...scanExclude);
let curFile = '';
for (const line of diff.split('\n')) {
  if (line.startsWith('+++ b/')) {
    curFile = line.slice(6);
    continue;
  }
  if (!line.startsWith('+') || line.startsWith('+++')) {
    continue;
  }
  const added = line.slice(1);
  const excerpt = added.trim().slice(0, 90);
  if (cfg.forbidEmDash && added.includes('\u2014') && !/\.svg$|\.json$/.test(curFile)) {
    fail('em-dash', `${curFile}: added line contains an em dash (U+2014): ${excerpt}`);
  }
  for (const rule of rules) {
    if (rule.files && !rule.files.test(curFile)) continue;
    if (rule.excludeFiles && rule.excludeFiles.test(curFile)) continue;
    if (!rule.re.test(added)) continue;
    if (rule.warn) {
      warnings.push(`${curFile}: ${rule.message}: ${excerpt}`);
    } else {
      fail('added-line', `${curFile}: ${rule.message}: ${excerpt}`);
    }
  }
}

// 3. Fast targeted repo checks on changed files only
const changedFiles = git('diff', '--name-only', '--diff-filter=ACMR', base)
  .split('\n')
  .filter(Boolean)
  .filter((f) => fs.existsSync(path.join(repo, f)));

const pkgPath = path.join(repo, 'package.json');
const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
const scripts = pkg.scripts || {};

const runPm = (cmdArgs, input) =>
  spawnSync(pm, cmdArgs, {
    cwd: repo,
    input,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
    timeout: 120000,
    maxBuffer: 32 << 20,
  });
const runChecked = (cat, label, cmdArgs) => {
  const r = runPm(cmdArgs);
  if (r.status !== 0) {
    const out = ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-18).join('\n');
    fail(cat, `${label} failed:\n${out}`);
  }
};

for (const entry of cfg.preflight.packageScripts || []) {
  const when = entry.when ? new RegExp(entry.when) : null;
  if (scripts[entry.script] && changedFiles.some((f) => !when || when.test(f))) {
    runChecked(entry.script, entry.script, ['run', entry.script]);
  }
}
const BATCH = 40;
const batches = (list) => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => list.slice(i * BATCH, (i + 1) * BATCH));
const lintPattern = new RegExp(cfg.preflight.lintPattern);
const lintable = changedFiles.filter((f) => lintPattern.test(f));
if (cfg.preflight.eslint && scripts.lint) {
  for (const [i, batch] of batches(lintable).entries()) {
    runChecked('eslint', `eslint (changed files, batch ${i + 1})`, ['exec', 'eslint', '--quiet', ...batch]);
  }
}

// Prettier, with the repo's own version and config. A file it reports is blocking only when the base held it
// formatted (or did not hold it).
const hasPrettier = Boolean(pkg.devDependencies?.prettier || pkg.dependencies?.prettier);
// A file moved on the branch has its base copy under its old path.
const renamedFrom = new Map(
  git('diff', '-M', '--name-status', '--diff-filter=R', base)
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((c) => c.length === 3)
    .map(([, from, to]) => [to, from])
);
const baseCheckFailed = [];
const formattedOnBase = (file) => {
  let text;
  try {
    text = execFileSync('git', ['-C', repo, 'show', `${base}:${renamedFrom.get(file) ?? file}`], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return true; // a new file: it has no excuse
  }
  const r = runPm(['exec', 'prettier', '--stdin-filepath', file], text);
  if (r.status !== 0) {
    baseCheckFailed.push(file); // a prettier crash or timeout proves nothing about the base: no excuse
    return true;
  }
  return r.stdout === text;
};
if (cfg.preflight.prettier && hasPrettier && changedFiles.length > 0) {
  const unformatted = [];
  for (const batch of batches(changedFiles)) {
    const r = runPm(['exec', 'prettier', '--check', '--ignore-unknown', ...batch]);
    if (r.status === 0) {
      continue;
    }
    const out = (r.stdout || '') + (r.stderr || '');
    const listed = batch.filter((f) => out.split('\n').some((l) => l.replace(/^\[warn\]\s+/, '').trim() === f));
    if (r.status !== 1 || !listed.length) {
      fail('prettier', `prettier --check failed:\n${out.trim().split('\n').slice(-18).join('\n')}`);
      continue;
    }
    unformatted.push(...listed);
  }
  const blocking = unformatted.filter(formattedOnBase);
  const excused = unformatted.filter((f) => !blocking.includes(f));
  if (blocking.length) {
    const failed = baseCheckFailed.length ? ` (prettier failed on the base copy of ${baseCheckFailed.join(', ')}, so it is not excused)` : '';
    fail('prettier', `prettier: unformatted file(s) that were formatted on the base (${pm} exec prettier --write <file>): ${blocking.join(', ')}${failed}`);
  }
  if (excused.length) {
    console.log(`prettier: ${excused.length} file(s) already unformatted on the base, not blocking: ${excused.join(', ')}`);
  }
}

// 4. Local ship-proof.mjs gate for listed Bug tests / Fix tests (no cloud round spent on a proof that cannot pass).
const NO_TEST_EXCLUDES = [
  '.',
  ':(exclude)*.test.*',
  ':(exclude)*.spec.*',
  ':(exclude)**/__tests__/**',
  ':(exclude)**/__snapshots__/**',
  // Test data stays with the tests: reverted with the fix, it turns a test red for nothing (a false "proven").
  ':(exclude)*.fixtures.*',
  ':(exclude)**/__fixtures__/**',
  ':(exclude)**/fixtures/**',
];
if (args.intention) {
  const intentionPath = path.resolve(String(args.intention).replace(/^~/, os.homedir()));
  if (!fs.existsSync(intentionPath)) {
    fail('proof', `round file not found: ${intentionPath}`);
  } else {
    const { bugTests, fixTests } = extractListedTests(fs.readFileSync(intentionPath, 'utf8'));
    const fixedSince = args['fixed-since'] ? String(args['fixed-since']) : '';
    const proofScript = path.join(HERE, 'ship-proof.mjs');
    if ((bugTests.length > 0 || (fixTests.length > 0 && fixedSince)) && fs.existsSync(proofScript)) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-ship-proof-'));
      try {
        const runProof = (cat, label, rev, testFiles) => {
          let rawDiff;
          try {
            rawDiff = execFileSync('git', ['-C', repo, 'diff', '--binary', rev, '--', ...NO_TEST_EXCLUDES], {
              maxBuffer: 64 << 20,
            });
          } catch (err) {
            fail(cat, `${label}: git diff failed for ${rev}: ${err.message}`);
            return;
          }
          if (cat === 'fixproof' && rawDiff.length === 0) {
            warnings.push(
              `Fix tests lists ${testFiles.length} file(s), but fix.diff is empty since ${rev.slice(0, 9)} (test-only change): prove it with ship-proof.mjs --mutate and leave Fix tests empty`
            );
            return;
          }
          const diffPath = path.join(tmpDir, `${cat}.diff`);
          fs.writeFileSync(diffPath, rawDiff);
          const r = spawnSync(
            process.execPath,
            [proofScript, '--repo', repo, '--diff', diffPath, '--tests', testFiles.join(','), '--runner', cfg.proof.runner],
            {
              cwd: repo,
              encoding: 'utf8',
              env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
              timeout: 300000,
              maxBuffer: 64 << 20,
            }
          );
          if (r.status !== 0) {
            const out = ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-24).join('\n');
            fail(cat, `${label} failed locally (fix the test proof before launching a cloud round):\n${out}`);
          } else {
            console.log(`${label}: OK (${testFiles.length}/${testFiles.length} proven locally)`);
          }
        };
        if (bugTests.length > 0) {
          runProof('bugproof', 'ship-proof (Bug tests)', base, bugTests);
        }
        if (fixTests.length > 0 && fixedSince) {
          runProof('fixproof', 'ship-proof (Fix tests)', fixedSince, fixTests);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
    if (fixTests.length > 0 && !fixedSince) {
      warnings.push(`Fix tests lists ${fixTests.length} file(s), but --fixed-since was not passed; the cloud round will skip fixproof`);
    }
  }
}

logPreflight();

if (warnings.length > 0) {
  console.warn('PRE-SHIP WARNINGS (non-blocking):');
  for (const w of warnings) {
    console.warn(`- ${w}`);
  }
}
if (errors.length > 0) {
  console.error('PRE-SHIP CHECK FAILED (fix locally before launching a cloud round):');
  for (const e of errors) {
    console.error(`- ${e}`);
  }
  process.exit(1);
}
console.log(`PRE-SHIP OK (${revList.length} commit(s), ${changedFiles.length} changed file(s))`);

function logPreflight() {
  const target = process.env.PRE_SHIP_LOG || path.join(cfg.runsDir, 'preflight.tsv');
  if (target === '/dev/null') return;
  try {
    let branch = '';
    let head = '';
    try { branch = git('branch', '--show-current') || 'detached'; } catch {}
    try { head = git('rev-parse', '--short=9', 'HEAD'); } catch {}
    const status = errors.length > 0 ? 'fail' : 'ok';
    const cats = categories.size > 0 ? [...categories].sort().join(',') : 'none';
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, `${new Date().toISOString()}\t${branch}\t${head}\t${status}\twarn=${warnings.length}\t${cats}\t${path.basename(repo)}\n`);
  } catch {
    // The summary line never breaks the pre-flight.
  }
}

// The "Bug tests" and "Fix tests" sections of a round file: one test path per line (or comma separated), with
// optional bullets, backticks and a trailing "(note)". "(none)", "none", "n/a" and "empty" are placeholders.
function extractListedTests(text) {
  const bug = [];
  const fix = [];
  const seenBug = new Set();
  const seenFix = new Set();
  const TEST_PATH_RE = /^[-•*\s]*(?:\d+[.)]\s*)?`?([^\s`()]+?\.(?:test|spec)\.[cm]?[jt]sx?)`?(?:\s|$|\(|:|;|,)/;
  const PLACEHOLDER_RE = /^(?:\(|none\b|n\/a\b|empty\b)/i;
  const pushPaths = (target, seen, raw) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const cleanStart = trimmed.replace(/^[-•*\s]+/, '').replace(/^`+/, '');
    if (PLACEHOLDER_RE.test(cleanStart)) return;
    // Strip trailing parenthetical commentary like " (R3 P1 ...)" while supporting comma-separated paths before it.
    const headPart = trimmed.replace(/\s+\([\s\S]*$/, '');
    for (const piece of headPart.split(',')) {
      const m = piece.trim().match(TEST_PATH_RE);
      if (m && !seen.has(m[1])) {
        seen.add(m[1]);
        target.push(m[1]);
      }
    }
  };
  let section = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const low = line.toLowerCase();
    const head = low.replace(/^#{0,3}\s*(?:\*\*)?/, '');
    if (/^bug tests\b/.test(head)) {
      section = 'bug';
      pushPaths(bug, seenBug, line.replace(/^#{0,3}\s*(?:\*\*)?bug tests(?:\*\*)?\s*:?\s*(?:\*\*)?/i, ''));
      continue;
    }
    if (/^fix tests\b/.test(head)) {
      section = 'fix';
      pushPaths(fix, seenFix, line.replace(/^#{0,3}\s*(?:\*\*)?fix tests(?:\*\*)?\s*:?\s*(?:\*\*)?/i, ''));
      continue;
    }
    if (/^#{1,3}\s+/.test(line) || /^(?:\*\*)?(?:rejection registry|round\s+\d+|classes already|intention\b|notes?\b)/.test(head)) {
      section = null;
      continue;
    }
    if (section && line) {
      pushPaths(section === 'bug' ? bug : fix, section === 'bug' ? seenBug : seenFix, line);
    }
  }
  return { bugTests: bug, fixTests: fix };
}

function parseArgs(list) {
  const o = {};
  for (let i = 0; i < list.length; i++) {
    const k = list[i].replace(/^--/, '');
    if (i + 1 < list.length && !list[i + 1].startsWith('--')) {
      o[k] = list[++i];
    } else {
      o[k] = true;
    }
  }
  return o;
}
