#!/usr/bin/env node
// risk-grade.mjs: the risk grade of a /ship branch, computed by code from the diff, never chosen by the agents.
//
//   node risk-grade.mjs --repo <worktree> [--base <sha>] [--md <out.md>] [--json <out.json>]
//
// Git only: no install, no test run, about a second. The rules come from the /ship settings (`riskGrade`, read on
// the local machine, never from the branch, so a branch cannot change its own grade). The worst criterion decides:
// - Zone: a changed code file matching a `zones.C` pattern (what signs, sends or moves money, or anything you
//   declare as such) is C; one matching `zones.B` (numbers shown to users, server, auth, shared state) is B; the
//   rest A.
// - Size: A up to `size.A` code files and lines, B up to `size.B`, then C. Tests and `ignorePatterns` (markdown by
//   default) count neither as code nor as risk.
// - Old tests: an existing test edited (more than its import lines) is B and must be named with its reason; a
//   deleted test, or an added skip / only / todo, blocks. A test renamed with its lines kept is not a change.
// - Stacked (only when --base is a branch the base branch does not hold yet): the diff does not show the code it
//   is built on, so the zone of the whole stack (base branch...HEAD) is its floor.
// It also lists what is "to justify" (a new dependency, a changed config file, and each `justify` pattern found on
// an added line of code, by default an environment variable read and a URL or network call: legitimate when the
// intention names them) and what is "blocking" (old-test blocks above, and an attribution trailer in a commit).
// Covers committed work only (base...HEAD): /ship commits before each round.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import shipConfig from './ship-config.cjs';

const cfg = shipConfig.loadConfig();
const rg = cfg.riskGrade;
const args = parseArgs(process.argv.slice(2));
const repo = path.resolve(args.repo || process.cwd());
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 64 << 20 }).trim();
const tryGit = (...a) => {
  try {
    return git(...a);
  } catch {
    return null;
  }
};

const devBase = git('merge-base', 'HEAD', cfg.baseRef);
const base = args.base ? git('rev-parse', `${args.base}^{commit}`) : devBase;
const isStacked = base !== devBase && tryGit('merge-base', '--is-ancestor', base, cfg.baseRef) === null;

const regexes = (list) => (list || []).map((r) => new RegExp(r, 'i'));
const testRes = regexes(rg.testPatterns);
const ignoreRes = regexes(rg.ignorePatterns);
const configRes = regexes(rg.configPatterns);
const zoneRes = { C: regexes(rg.zones?.C), B: regexes(rg.zones?.B) };
const justifyRules = (rg.justify || []).map((j) => ({ label: j.label, re: new RegExp(j.pattern) }));
const isTest = (p) => testRes.some((r) => r.test(p));
const isCode = (p) => !isTest(p) && !ignoreRes.some((r) => r.test(p));

function scan(from) {
  const rows = git('diff', '--numstat', '--no-renames', `${from}...HEAD`)
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'))
    .map(([a, d, p]) => ({ path: p, lines: (Number(a) || 0) + (Number(d) || 0) }));
  const code = rows.filter((r) => isCode(r.path));
  const codeLines = code.reduce((n, r) => n + r.lines, 0);
  const inZone = (level) => code.filter((r) => zoneRes[level].some((re) => re.test(r.path))).map((r) => r.path);
  const c = inZone('C');
  const b = inZone('B');
  const list = (files) => files.slice(0, 5).map((f) => `\`${f}\``).join(', ') + (files.length > 5 ? `, +${files.length - 5}` : '');
  const zone = c.length
    ? { name: 'Zone', level: 'C', why: `money or irreversible actions: ${list(c)}` }
    : b.length
      ? { name: 'Zone', level: 'B', why: `shown numbers, server, auth or shared state: ${list(b)}` }
      : { name: 'Zone', level: 'A', why: code.length ? 'no sensitive zone touched' : 'no code file changed' };
  const { A, B } = rg.size;
  const sizeLevel = code.length <= A.files && codeLines <= A.lines ? 'A' : code.length <= B.files && codeLines <= B.lines ? 'B' : 'C';
  const size = { name: 'Size', level: sizeLevel, why: `${code.length} code file(s), ${codeLines} line(s) changed (tests and docs excluded)` };
  return { rows, code, codeLines, zone, size };
}

const main = scan(base);
const stack = isStacked ? scan(devBase) : null;

// Old tests: a deleted test or an added skip / only / todo blocks; an edited one (more than an import line) is named
// with its reason. A test moved to a new name (git's rename, or the same name with another extension, .test.ts ->
// .test.tsx) is judged on its old lines: all kept is no change, some gone is an edit.
const SKIPPED = /\b(it|test|describe)\.(skip|only|todo)\b|\b(xit|xtest|xdescribe)\s*\(/;
const IMPORT_LINE = /^\s*import\b.*\bfrom\s*['"][^'"]+['"];?\s*$/;
const addedLines = (file) =>
  git('diff', '-U0', `${base}...HEAD`, '--', file)
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1));
const lost = (from, to) => {
  const kept = new Set(git('show', `HEAD:${to}`).split('\n').map((l) => l.trim()));
  return git('show', `${base}:${from}`)
    .split('\n')
    .some((l) => l.trim() && !IMPORT_LINE.test(l) && !kept.has(l.trim()));
};
const testRows = git('diff', '-M', '--name-status', `${base}...HEAD`)
  .split('\n')
  .filter(Boolean)
  .map((r) => r.split('\t'))
  .filter(([, from, to = from]) => isTest(from) || isTest(to));
const stem = (p) => p.replace(/\.[cm]?[jt]sx?$/, '');
const newTests = testRows.filter(([st]) => st === 'A').map(([, p]) => p);
const testBlocks = new Set();
const changedTests = new Set();
for (const [st, from, to0] of testRows) {
  const to = st === 'D' ? newTests.find((p) => stem(p) === stem(from)) : to0 || from;
  if (!to) {
    testBlocks.add(`deletes \`${from}\``);
  } else if (addedLines(to).some((l) => SKIPPED.test(l))) {
    testBlocks.add(`adds a skip, only or todo in \`${to}\``);
  } else if (!st.startsWith('A') && lost(from, to)) {
    changedTests.add(from === to ? to : `${from} -> ${to}`);
  }
}
const blocks = [...testBlocks];
const changed = [...changedTests];

// To justify: new dependencies, changed config files, and the `justify` patterns on added lines of code.
const justify = [];
const changedPaths = main.rows.map((r) => r.path);
for (const pkgFile of changedPaths.filter((p) => /(^|\/)package\.json$/.test(p))) {
  const read = (rev) => {
    try {
      return JSON.parse(git('show', `${rev}:${pkgFile}`));
    } catch {
      return {};
    }
  };
  const deps = (p) => new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((k) => Object.keys(p[k] || {})));
  const before = deps(read(base));
  for (const name of deps(read('HEAD'))) {
    if (!before.has(name)) justify.push(`new dependency \`${name}\` in \`${pkgFile}\``);
  }
}
for (const file of changedPaths.filter((p) => configRes.some((r) => r.test(p)))) {
  justify.push(`config file changed: \`${file}\``);
}
for (const { path: file } of main.code) {
  const lines = addedLines(file);
  for (const rule of justifyRules) {
    if (lines.some((l) => rule.re.test(l))) justify.push(`${rule.label} in \`${file}\``);
  }
}

// Blocking: the old-test blocks, and an attribution trailer in a commit message.
const blocking = [...blocks];
if (cfg.commits.forbidTrailers) {
  for (const sha of git('rev-list', `${base}..HEAD`).split('\n').filter(Boolean)) {
    if (/Co-Authored-By:|Generated with \[?Claude|🤖 Generated/i.test(git('log', '-1', '--format=%B', sha))) {
      blocking.push(`commit \`${sha.slice(0, 9)}\` carries an attribution trailer`);
    }
  }
}

const criteria = [
  main.zone,
  main.size,
  {
    name: 'Old tests',
    level: blocks.length ? 'C' : changed.length ? 'B' : 'A',
    why: blocks.length
      ? blocks.join('; ')
      : changed.length
        ? `changed, each named with its reason: ${changed.map((f) => `\`${f}\``).join(', ')}`
        : 'untouched',
  },
];
if (stack) {
  criteria.push({
    name: 'Stacked',
    level: stack.zone.level,
    why: `on \`${base.slice(0, 9)}\`, which ${cfg.baseRef} does not hold yet; the zone of the whole stack: ${stack.zone.why}`,
  });
}
const LEVELS = ['A', 'B', 'C'];
const NAMES = { A: 'quick merge', B: 'normal review', C: 'deep review, by the code owner' };
const grade = criteria.reduce((g, c) => (LEVELS.indexOf(c.level) > LEVELS.indexOf(g) ? c.level : g), 'A');

const md = [
  `## Risk grade: ${grade}, ${NAMES[grade]}`,
  '',
  `Computed from the diff against \`${base.slice(0, 9)}\` by \`risk-grade.mjs\`, not chosen by the agents that reviewed it. The worst criterion decides.`,
  '',
  '| Criterion | Level | Why |',
  '|---|---|---|',
  ...criteria.map((c) => `| ${c.name} | ${c.level} | ${String(c.why).replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`),
  ...(justify.length ? ['', '**To justify** (each must follow from the intention):', ...justify.map((j) => `- ${j}`)] : []),
  ...(blocking.length ? ['', '**Blocking:**', ...blocking.map((b) => `- ${b}`)] : []),
  '',
].join('\n');

const result = { grade, base, criteria, changedTests: changed, justify, blocking, codeFiles: main.code.length, codeLines: main.codeLines };
if (args.md) {
  fs.writeFileSync(args.md, md);
}
if (args.json) {
  fs.writeFileSync(args.json, JSON.stringify(result, null, 2) + '\n');
}
process.stdout.write(md);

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
