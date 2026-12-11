#!/usr/bin/env node
// ship-proof.mjs: proves, by code and not by an agent's reading, that each listed test fails without a change and
// passes with it. /ship runs it in every cloud round (step 3 of the round prompt), and locally before a round
// (pre-ship-check.mjs) or for test-only mutations.
//
// Mode 1 (diff reversal, standard in cloud rounds):
//   node ship-proof.mjs --diff <change.diff> --tests <a.test.ts,b.test.tsx> [--repo <checkout>] [--runner "<cmd>"] [--json <out.json>]
//
// Mode 2 (single-expression mutation in a scratch copy, for test-only fixes where fix.diff is empty):
//   node ship-proof.mjs --mutate <src/file.ts> --from "<guarded expr>" --to "<mutated expr>" --tests <a.test.ts> [--repo <checkout>]
//
// --runner: the command that runs one test file, the file appended (default "pnpm exec vitest run"). Leading
// KEY=VALUE words become environment variables ("NODE_ENV=development pnpm exec vitest run"). The summary line it
// prints is read in the Vitest or Jest format ("Tests  1 failed | 2 passed", "Tests: 1 failed, 2 passed").
// This file travels alone to the cloud session: it reads no settings file, everything comes from its arguments.
//
// Proven = fails on an assertion without the change (or with the mutation) and passes on the checkout.
// A failure that only comes from a missing import, export or module proves nothing and is rejected.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = parseArgs(process.argv.slice(2));
const repo = path.resolve(args.repo || process.cwd());
const mutateFile = args.mutate ? String(args.mutate) : null;
const diffFile = mutateFile ? null : path.resolve(need('diff'));
const tests = String(need('tests'))
  .split(/[,\n]/)
  .map((s) => s.trim())
  .filter(Boolean);
const runner = parseRunner(typeof args.runner === 'string' ? args.runner : 'pnpm exec vitest run');

const IMPORT_FAIL =
  /does not provide an export named|is not a function|is not defined|Cannot find module|Failed to resolve import|Failed to load url|has no exported member|is not exported/i;
const WHY = {
  proven: 'proven: red without the change on an assertion, green with it',
  green_without: 'NOT proven: green without the change, the test does not show the bug',
  import_only: 'NOT proven: red without the change only because of a missing import or export',
  error_without: 'NOT proven: does not run without the change (no test executed)',
  red_with: 'NOT proven: red with the change',
  missing: 'NOT proven: test file absent from the branch',
  no_diff: 'NOT proven: no diff to take out',
  apply_failed: 'NOT proven: the diff or the mutation does not apply cleanly',
};

const results = run();
const proven = results.filter((r) => r.verdict === 'proven').length;
const out = { proven, listed: results.length, results };
if (args.json) {
  fs.writeFileSync(args.json, JSON.stringify(out, null, 2) + '\n');
}
for (const r of results) {
  console.log(`${r.file}: ${WHY[r.verdict]}${r.counts ? ` (${r.counts})` : ''}`);
  if (r.verdict !== 'proven' && r.excerpt) {
    console.log(r.excerpt.replace(/^/gm, '    '));
  }
}
console.log(`PROOF ${proven}/${results.length}`);
process.exit(proven === results.length ? 0 : 1);

function run() {
  const all = (verdict) => tests.map((file) => ({ file, verdict }));
  if (!mutateFile && (!fs.existsSync(diffFile) || !fs.statSync(diffFile).size)) {
    return all('no_diff');
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-proof-'));
  try {
    copyTracked(tmp);
    if (mutateFile) {
      const target = path.join(tmp, mutateFile);
      const fromExpr = String(need('from'));
      const toExpr = args.to === true || args.to === undefined ? '' : String(args.to);
      if (!fs.existsSync(target)) {
        return all('apply_failed');
      }
      const src = fs.readFileSync(target, 'utf8');
      if (!src.includes(fromExpr)) {
        return all('apply_failed');
      }
      fs.writeFileSync(target, src.replace(fromExpr, toExpr));
    } else {
      try {
        execFileSync('git', ['apply', '-R', '--whitespace=nowarn', diffFile], { cwd: tmp, stdio: 'pipe' });
      } catch {
        return all('apply_failed');
      }
    }
    return tests.map((file) => {
      if (!fs.existsSync(path.join(repo, file))) {
        return { file, verdict: 'missing' };
      }
      fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
      fs.copyFileSync(path.join(repo, file), path.join(tmp, file));
      const without = runTest(tmp, file);
      const withChange = runTest(repo, file);
      const counts = `without: ${without.passed} passed, ${without.failed} failed; with: ${withChange.passed} passed, ${withChange.failed} failed`;
      const excerpt = without.out
        .split('\n')
        .filter((l) => /FAIL|✗|×|AssertionError|Expected|Received|Error:/.test(l))
        .slice(0, 8)
        .join('\n');
      let verdict;
      if (without.failed === 0 && without.passed > 0) {
        verdict = 'green_without';
      } else if (without.failed === 0) {
        verdict = 'error_without';
      } else if (IMPORT_FAIL.test(without.out) && (without.assertions === 0 || /Failed Suites/i.test(without.out))) {
        verdict = 'import_only';
      } else if (!(withChange.failed === 0 && withChange.passed > 0)) {
        verdict = 'red_with';
      } else {
        verdict = 'proven';
      }
      return { file, verdict, counts, excerpt };
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function copyTracked(dest) {
  const list = execFileSync('git', ['-C', repo, 'ls-files', '-s', '-z'], { encoding: 'utf8', maxBuffer: 256 << 20 })
    .split('\0')
    .filter(Boolean)
    .map((l) => l.split('\t'))
    .filter(([meta]) => !meta.startsWith('160000'))
    .map(([, p]) => p);
  for (const p of list) {
    const from = path.join(repo, p);
    if (!fs.existsSync(from)) {
      continue;
    }
    fs.mkdirSync(path.dirname(path.join(dest, p)), { recursive: true });
    fs.cpSync(from, path.join(dest, p), { verbatimSymlinks: true });
  }
  if (fs.existsSync(path.join(repo, 'node_modules'))) {
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dest, 'node_modules'));
  }
}

function parseRunner(text) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const env = {};
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
    const [key, ...rest] = words.shift().split('=');
    env[key] = rest.join('=');
  }
  if (!words.length) {
    console.error('--runner needs a command');
    process.exit(2);
  }
  return { env, cmd: words[0], args: words.slice(1) };
}

function runTest(cwd, file) {
  const r = spawnSync(runner.cmd, [...runner.args, file], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', ...runner.env },
    timeout: 600000,
    maxBuffer: 64 << 20,
  });
  const out = ((r.stdout || '') + (r.stderr || '')).replace(/\u001b\[[0-9;]*m/g, '');
  const line = out.match(/^\s*Tests:?\s+(.*)$/m)?.[1] || '';
  const assertions = +(line.match(/(\d+) failed/)?.[1] || 0);
  const passed = +(line.match(/(\d+) passed/)?.[1] || 0);
  const suiteFailed = /Failed Suites|FAIL\s/.test(out) && !assertions && !passed ? 1 : 0;
  return { out, failed: assertions || suiteFailed, assertions, passed };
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

function need(k) {
  if (!args[k] || args[k] === true) {
    console.error(`missing --${k}`);
    process.exit(2);
  }
  return args[k];
}
