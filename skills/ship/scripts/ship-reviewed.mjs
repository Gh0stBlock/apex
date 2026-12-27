#!/usr/bin/env node
// ship-reviewed.mjs: is the commit about to be pushed the one the last empty /ship round reviewed?
//
//   node ship-reviewed.mjs --repo <worktree> [--branch <name>] [--ledger <ledger.tsv>] [--base <ref>] [--head <rev>]
//
// A passing review on an out-of-date commit means nothing: fixes committed after the last round that reviewed
// anything would otherwise reach the base branch unreviewed. This check is code, run locally right before the push
// (and by ship-merge-guard.mjs before the merge), never judged by an agent.
//
// READY when:
//   - The ledger holds an empty round (verdict=empty) for the branch at HEAD or an ancestor of it (with no newer
//     non-empty review round), the tree has no uncommitted change, and every commit since is either a merge of the base
//     whose files do not make a behavioural change to the branch's own files, or a non-behaviour commit (files matching
//     `nonBehaviourPaths` in the /ship settings, markdown by default, or a JS/TS/TSX comment-only edit with an
//     identical TypeScript AST and identical directive comments).
//   - OR the latest review round is an [S]-only round (verdict=non-empty, bm=0, gates=pass, all listed bugproof and
//     fixproof proven) and at least one non-merge commit since then changed only non-behaviour files. Full static and
//     unit-test verification then runs through pre-ship-check.mjs and the PR's CI, checked on the exact head SHA by
//     ship-merge-guard.mjs.
// Anything else is NOT READY, with the commits or files that no round reviewed. Exit code 0 when ready, 1 when not,
// 2 on a usage error.
//
// A checks-only round (smoke) reviews nothing: when the last empty row is one, the review that counts is the last
// review round before it (any verdict), and the branch's behaviour must not have changed between that round's commit
// and the smoke's. A non-empty review round can be closed (with or without smoke) only when it kept no [B/M] (bm=0),
// gates passed, and every listed proof passed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import shipConfig from './ship-config.cjs';

const args = {};
for (let i = 2; i < process.argv.length; i += 1) {
  const key = process.argv[i].replace(/^--/, '');
  args[key] = process.argv[i + 1];
  i += 1;
}
if (!args.repo) {
  process.stderr.write('usage: node ship-reviewed.mjs --repo <worktree> [--branch <name>] [--ledger <file>] [--base <ref>]\n');
  process.exit(2);
}
const cfg = shipConfig.loadConfig();
const repo = path.resolve(args.repo.replace(/^~/, os.homedir()));
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 64 << 20 }).trim();
const gitRaw = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
const tryGit = (...a) => {
  try {
    return git(...a);
  } catch {
    return null;
  }
};
const tryGitRaw = (...a) => {
  try {
    return gitRaw(...a);
  } catch {
    return null;
  }
};

const branch = args.branch || git('branch', '--show-current');
const base = args.base || cfg.baseRef;
const ledger = args.ledger || path.join(cfg.runsDir, 'ledger.tsv');
const head = git('rev-parse', args.head || 'HEAD');

const say = (ready, lines) => {
  process.stdout.write([`${ready ? 'READY' : 'NOT READY'}: ${branch} at ${head.slice(0, 9)}`, ...lines].join('\n') + '\n');
  process.exit(ready ? 0 : 1);
};

// Fail-closed TypeScript AST comment-only verifier.
// Returns true ONLY when both revisions hold an existing JS/TS/TSX file with identical file mode,
// identical shebang, zero parse diagnostics, identical comment-stripped TypeScript AST print output,
// and an identical ordered list of compiler/linter/bundler/coverage/i18n directive comments.
const COMMENT_ONLY_EXTS = new Set(['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs']);
const JS_EXTS = new Set(['js', 'jsx', 'mjs', 'cjs']);
const DIRECTIVE_COMMENT_RE =
  /@ts-(?:ignore|expect-error|nocheck|check)\b|^\/\/\/\s*<|\beslint(?:-disable|-enable|\b)|^\/\*\s*(?:global|globals|exported)\s+|\b(?:biome|oxlint)-(?:ignore|disable)\b|\b(?:v8|c8|istanbul)\s+ignore\b|\bprettier-ignore\b|\bwebpack\w*|\bvite-ignore\b|\bturbopack\w*|[@#]__(?:PURE|NO_SIDE_EFFECTS)__|@jsx\w*\b|@vitest-environment\b|\/\*\s*i18n\b|sourceMappingURL=/i;
const JS_JSDOC_DIRECTIVE_RE =
  /@(?:type|typedef|param|returns?|template|callback|satisfies|augments|extends|implements|override|readonly|public|private|protected)\b/i;

let cachedTs;
function loadTypeScript() {
  if (cachedTs !== undefined) return cachedTs;
  if (process.env.SHIP_REVIEWED_NO_TS === '1') {
    cachedTs = null;
    return null;
  }
  // The repo's own compiler first, then the one named in the settings, then any this script can resolve.
  const req = createRequire(import.meta.url);
  const candidates = [path.join(repo, 'node_modules', 'typescript'), cfg.typescriptPath, 'typescript'].filter(Boolean);
  for (const p of candidates) {
    try {
      cachedTs = req(p);
      return cachedTs;
    } catch {
      // try next candidate
    }
  }
  cachedTs = null;
  return null;
}

function extractCommentsFromAst(ts, sf, text) {
  const seen = new Map();
  let tokenIdx = 0;
  const visit = (node) => {
    const children = node.getChildren(sf);
    if (children.length === 0) {
      const idx = tokenIdx++;
      const start = node.getStart(sf, false);
      if (node.kind !== ts.SyntaxKind.JsxText && start > node.pos) {
        const trivia = text.slice(node.pos, start);
        for (const r of ts.getLeadingCommentRanges(trivia, 0) || []) {
          const abs = node.pos + r.pos;
          if (!seen.has(abs)) {
            const before = trivia.slice(0, r.pos);
            const after = trivia.slice(r.end);
            const newlinesToToken = (after.match(/\r\n|\r|\n/g) || []).length;
            const hasOtherCommentAfter = (ts.getLeadingCommentRanges(after, 0) || []).length > 0;
            seen.set(abs, {
              text: trivia.slice(r.pos, r.end),
              tokenIdx: idx,
              kind: node.kind,
              sameLineAsPrev: !/\r|\n/.test(before),
              newlinesToToken,
              hasOtherCommentAfter,
            });
          }
        }
      }
      return;
    }
    for (const c of children) visit(c);
  };
  visit(sf);
  return [...seen.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}

function isCommentOnlyChange(revA, revB, file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!COMMENT_ONLY_EXTS.has(ext)) return false;
  // Require plain modification with unchanged file mode (no add, delete, rename, or chmod).
  const rawMeta = tryGit('diff', '--raw', '--no-renames', revA, revB, '--', file);
  if (!rawMeta) return false;
  const metaMatch = rawMeta.match(/^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\t/);
  if (!metaMatch || metaMatch[3] !== 'M' || metaMatch[1] !== metaMatch[2]) return false;

  const before = tryGitRaw('show', `${revA}:${file}`);
  const after = tryGitRaw('show', `${revB}:${file}`);
  if (before === null || after === null) return false;
  if (before === after) return true;

  if (before.startsWith('#!') || after.startsWith('#!')) {
    if (before.split('\n', 1)[0] !== after.split('\n', 1)[0]) return false;
  }

  const ts = loadTypeScript();
  if (!ts) return false;

  const kindMap = {
    ts: ts.ScriptKind.TS,
    mts: ts.ScriptKind.TS,
    cts: ts.ScriptKind.TS,
    tsx: ts.ScriptKind.TSX,
    js: ts.ScriptKind.JS,
    mjs: ts.ScriptKind.JS,
    cjs: ts.ScriptKind.JS,
    jsx: ts.ScriptKind.JSX,
  };
  const kind = kindMap[ext];
  try {
    const sfA = ts.createSourceFile(file, before, ts.ScriptTarget.Latest, true, kind);
    const sfB = ts.createSourceFile(file, after, ts.ScriptTarget.Latest, true, kind);
    if ((sfA.parseDiagnostics?.length || 0) > 0 || (sfB.parseDiagnostics?.length || 0) > 0) return false;

    const printer = ts.createPrinter({ removeComments: true });
    if (printer.printFile(sfA) !== printer.printFile(sfB)) return false;

    const isJs = JS_EXTS.has(ext);
    const isDirective = (c) => DIRECTIVE_COMMENT_RE.test(c.text) || (isJs && JS_JSDOC_DIRECTIVE_RE.test(c.text));
    const dirKey = (c) => `${c.tokenIdx}:${c.kind}:${c.sameLineAsPrev}:${c.newlinesToToken}:${c.hasOtherCommentAfter}:${c.text}`;
    const dirA = extractCommentsFromAst(ts, sfA, before).filter(isDirective).map(dirKey);
    const dirB = extractCommentsFromAst(ts, sfB, after).filter(isDirective).map(dirKey);
    if (dirA.length !== dirB.length || dirA.some((k, i) => k !== dirB[i])) return false;
    return true;
  } catch {
    return false;
  }
}

// Files that carry no behaviour (`nonBehaviourPaths`: markdown by default, often translation catalogs too); JS/TS/TSX
// edits with an identical AST and identical directives carry none either.
const nonBehaviour = (cfg.nonBehaviourPaths || []).map((r) => new RegExp(r));
const isNonCodePath = (f) => nonBehaviour.some((re) => re.test(f));
const classifyDiff = (revA, revB, files) => {
  const behavioural = [];
  const commentOnly = [];
  const nonBehaviourFiles = [];
  for (const f of files) {
    if (isNonCodePath(f)) {
      nonBehaviourFiles.push(f);
    } else if (isCommentOnlyChange(revA, revB, f)) {
      commentOnly.push(f);
    } else {
      behavioural.push(f);
    }
  }
  return { behavioural, commentOnly, nonBehaviourFiles };
};

const parseProof = (text, key) => {
  const m = text.match(new RegExp(`\\b${key}=(\\d+)/(\\d+)\\b`));
  return m ? { proven: Number(m[1]), listed: Number(m[2]) } : null;
};

// Parse ledger rows for this branch whose commit git knows.
const rows = (fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : '')
  .split('\n')
  .map((l) => l.split('\t'))
  .filter((c) => c[1] === branch);
// Checks-only rounds: `<N>-smoke` today, `<N>-checks`, `checks` or `<N>-smoke-2` in older rows.
const nonContinueCols = (c) => c.slice(5).filter((col) => !/^continue=/i.test(col.trim()));
const isSmoke = (c) => /smoke|checks/i.test(c[3] || '') || /\bsmoke=checks-only\b|\bscope=checks\b/.test(nonContinueCols(c).join('\t'));

let reviewed = null;
let round = null;
let smoke = false;
let reviewedGrade = null;
let lastReview = null;
let reviewBeforeSmoke = null;
let lastEmptyIdx = -1;
let lastReviewIdx = -1;

for (let i = 0; i < rows.length; i += 1) {
  const c = rows[i];
  const tail = c.slice(5);
  // Scan from the right so a trailing `continue=<reason>` column never hides the commit SHA.
  let sha = '';
  for (let j = tail.length - 1; j >= 0; j -= 1) {
    const cand = tail[j].trim();
    if (/^[0-9a-f]{7,40}$/i.test(cand) && tryGit('rev-parse', '--verify', '-q', `${cand}^{commit}`)) {
      sha = cand;
      break;
    }
  }
  if (!sha) {
    continue;
  }
  const rest = nonContinueCols(c).join('\t');
  const empty = /verdict=empty\b/.test(rest);
  const rowGrade = (rest.match(/\bgrade=([ABC])\b/) || [])[1] || null;
  if (!isSmoke(c)) {
    const bm = (rest.match(/\bbm=(\d+)\b/) || [])[1];
    const gates = (rest.match(/\bgates=(pass|fail)\b/) || [])[1] || null;
    const bugproof = parseProof(rest, 'bugproof');
    const fixproof = parseProof(rest, 'fixproof');
    const unprovenProof =
      (bugproof !== null && bugproof.proven < bugproof.listed) ||
      (fixproof !== null && fixproof.proven < fixproof.listed);
    lastReview = {
      sha: git('rev-parse', sha),
      round: c[3],
      grade: rowGrade,
      empty,
      bm: bm === undefined ? null : Number(bm),
      gates,
      unprovenProof,
      bugproof,
      fixproof,
    };
    lastReviewIdx = i;
  }
  if (empty) {
    reviewed = git('rev-parse', sha);
    round = c[3];
    smoke = isSmoke(c);
    reviewBeforeSmoke = smoke ? lastReview : null;
    reviewedGrade = smoke ? (lastReview?.grade ?? null) : rowGrade;
    lastEmptyIdx = i;
  }
}

const lines = (out) => out.split('\n').filter(Boolean);
const ownAt = (rev) => lines(git('diff', '--name-only', `${git('merge-base', rev, base)}...${rev}`));
const dirty = !args.head && git('status', '--porcelain', '--untracked-files=no') ? ['- uncommitted changes to tracked files'] : [];

const explainClosureRefusal = (from, prefix) => {
  const was = `last review round ${from.round} at ${from.sha.slice(0, 9)}, verdict ${from.empty ? 'empty' : 'non-empty'}`;
  if (!from.empty && from.bm !== 0) {
    return `${prefix}: the review that counts is the ${was} with ${from.bm === null ? 'no bm= count' : `bm=${from.bm}`}: a checks-only round closes only an [S]-only round (run a review round)`;
  }
  if (!from.empty && from.gates !== 'pass') {
    return `${prefix}: the review that counts is the ${was} with ${from.gates === null ? 'no gates= status' : `gates=${from.gates}`}: fix the failing gate and run a review round`;
  }
  if (!from.empty && from.unprovenProof) {
    const bp = from.bugproof ? `bugproof=${from.bugproof.proven}/${from.bugproof.listed}` : '';
    const fp = from.fixproof ? `fixproof=${from.fixproof.proven}/${from.fixproof.listed}` : '';
    return `${prefix}: the review that counts is the ${was} with unproven proof (${[bp, fp].filter(Boolean).join(', ')}): fix the test proof and run a review round`;
  }
  return null;
};

// Path B: Direct non-behaviour close of a latest non-empty [S]-only review round (no cloud smoke round required).
// Applies when there is no empty round, OR when a newer non-empty review round happened after an earlier empty round.
if (lastReview && !lastReview.empty && lastReviewIdx > lastEmptyIdx) {
  const lastLabel = `- last review round: round ${lastReview.round} at ${lastReview.sha.slice(0, 9)} (verdict non-empty)`;
  if (lastReview.bm === 0 && lastReview.gates === 'pass' && !lastReview.unprovenProof && head !== lastReview.sha) {
    const problems = [...dirty];
    const commentNotes = new Set();
    const docNotes = new Set();
    let hasNonMergeFix = false;
    if (tryGit('merge-base', '--is-ancestor', lastReview.sha, head) !== null) {
      const own = new Set(ownAt(lastReview.sha));
      const since = lines(git('rev-list', '--first-parent', '--reverse', `${lastReview.sha}..${head}`));
      for (const sha of since) {
        const parents = git('rev-list', '--parents', '-n', '1', sha).split(' ').slice(1);
        const subject = git('log', '-1', '--format=%s', sha);
        const fromBase = parents.length > 1 && tryGit('merge-base', '--is-ancestor', parents[1], base) !== null;
        const touched = lines(git('diff', '--name-only', parents[0], sha));
        if (fromBase) {
          const ownTouched = touched.filter((f) => own.has(f));
          const { behavioural, commentOnly } = classifyDiff(parents[0], sha, ownTouched);
          commentOnly.forEach((f) => commentNotes.add(f));
          if (behavioural.length) {
            problems.push(`- ${sha.slice(0, 9)} ${subject} (a merge of the base that touches the branch's files: ${behavioural.slice(0, 5).join(', ')})`);
          }
        } else {
          hasNonMergeFix = true;
          const { behavioural, commentOnly, nonBehaviourFiles } = classifyDiff(parents[0], sha, touched);
          commentOnly.forEach((f) => commentNotes.add(f));
          nonBehaviourFiles.forEach((f) => docNotes.add(f));
          if (behavioural.length) {
            problems.push(`- ${sha.slice(0, 9)} ${subject} (behavioural change not reviewed by any round: ${behavioural.slice(0, 5).join(', ')})`);
          }
        }
      }
      // Verify the net diff on the branch's own files actually changed at least one non-behaviour file and no behaviour file.
      const ownBoth = new Set([...ownAt(lastReview.sha), ...ownAt(head)]);
      const netChanged = lines(git('diff', '--name-only', lastReview.sha, head)).filter((f) => ownBoth.has(f));
      const net = classifyDiff(lastReview.sha, head, netChanged);
      if (net.behavioural.length) {
        problems.push(`- branch code changed since round ${lastReview.round}: ${net.behavioural.slice(0, 8).join(', ')}`);
      }
      if (!hasNonMergeFix || (net.nonBehaviourFiles.length === 0 && net.commentOnly.length === 0)) {
        problems.push(`- no non-behaviour fix commit since non-empty round ${lastReview.round} (run a review round)`);
      }
      if (problems.length === 0) {
        const parts = [];
        if (docNotes.size) parts.push(`non-behaviour files: ${[...docNotes].slice(0, 5).join(', ')}`);
        if (commentNotes.size) parts.push(`comment-only: ${[...commentNotes].slice(0, 5).join(', ')}`);
        say(true, [
          `${lastLabel} (bm=0, gates=${lastReview.gates || 'pass'}, proofs ok)`,
          ...(lastReview.grade ? [`- review grade: ${lastReview.grade}`] : []),
          `- closed by non-behaviour fix only (${parts.join('; ')}); run pre-ship-check.mjs and verify PR CI with ship-merge-guard.mjs before merging`,
        ]);
      }
      say(false, [lastLabel, ...problems]);
    } else {
      // History rewritten since lastReview: require clean tree, at least one non-behaviour change, zero behaviour changes.
      const ownBoth = new Set([...ownAt(lastReview.sha), ...ownAt(head)]);
      const netChanged = lines(git('diff', '--name-only', lastReview.sha, head)).filter((f) => ownBoth.has(f));
      const net = classifyDiff(lastReview.sha, head, netChanged);
      if (dirty.length === 0 && net.behavioural.length === 0 && (net.nonBehaviourFiles.length > 0 || net.commentOnly.length > 0)) {
        const parts = [];
        if (net.nonBehaviourFiles.length) parts.push(`non-behaviour files: ${net.nonBehaviourFiles.slice(0, 5).join(', ')}`);
        if (net.commentOnly.length) parts.push(`comment-only: ${net.commentOnly.slice(0, 5).join(', ')}`);
        say(true, [
          `${lastLabel} (bm=0, gates=${lastReview.gates || 'pass'}, proofs ok)`,
          ...(lastReview.grade ? [`- review grade: ${lastReview.grade}`] : []),
          `- history rewritten, closed by non-behaviour fix only (${parts.join('; ')}); run pre-ship-check.mjs and verify PR CI with ship-merge-guard.mjs before merging`,
        ]);
      }
      say(false, [
        lastLabel,
        `- not an ancestor of HEAD, and branch code differs or has no non-behaviour fix: ${net.behavioural.slice(0, 8).join(', ') || 'no non-behaviour change'}`,
        ...dirty,
      ]);
    }
  }
  const refusal = explainClosureRefusal(lastReview, '- cannot close without a review round');
  say(false, [
    ...(reviewed ? [] : [`- no empty /ship round with a known commit in ${ledger} for this branch`]),
    refusal || `${lastLabel} at HEAD with no fix commit since (run a review round)`,
  ]);
}

if (!reviewed) {
  say(false, [`- no empty /ship round with a known commit in ${ledger} for this branch`]);
}

let last = `- last empty round: round ${round} at ${reviewed.slice(0, 9)}`;

if (smoke) {
  if (!reviewBeforeSmoke) {
    say(false, [`${last} (checks only)`, '- no review round before it: a checks-only round never reviews a branch']);
  }
  const from = reviewBeforeSmoke;
  const own = new Set([...ownAt(from.sha), ...ownAt(reviewed)]);
  const diffFiles = lines(git('diff', '--name-only', from.sha, reviewed)).filter((f) => own.has(f));
  const { behavioural, commentOnly } = classifyDiff(from.sha, reviewed, diffFiles);
  const was = `last review round ${from.round} at ${from.sha.slice(0, 9)}, verdict ${from.empty ? 'empty' : 'non-empty'}`;
  if (!from.empty && from.bm !== 0) {
    say(false, [
      `${last} (checks only)`,
      `- the review that counts is the ${was} with ${from.bm === null ? 'no bm= count' : `bm=${from.bm}`}: a checks-only round closes only an [S]-only round (run a review round)`,
    ]);
  }
  if (!from.empty && from.gates !== 'pass') {
    say(false, [
      `${last} (checks only)`,
      `- the review that counts is the ${was} with ${from.gates === null ? 'no gates= status' : `gates=${from.gates}`}: a checks-only round cannot close a non-passing gate (run a review round)`,
    ]);
  }
  if (!from.empty && from.unprovenProof) {
    say(false, [
      `${last} (checks only)`,
      `- the review that counts is the ${was} with unproven proof: a checks-only round cannot close an unproven test proof (run a review round)`,
    ]);
  }
  if (behavioural.length) {
    say(false, [
      `${last} (checks only)`,
      `- the review that counts is the ${was}; the branch's code changed since: ${behavioural.slice(0, 8).join(', ')} (run a review round)`,
    ]);
  }
  const extra = commentOnly.length ? `, comment-only: ${commentOnly.slice(0, 5).join(', ')}` : '';
  last += ` (checks only; ${was}, only non-behaviour files${extra} changed since)`;
}

if (tryGit('merge-base', '--is-ancestor', reviewed, head) === null) {
  // History rewritten since the round (a rebase, a branch recreated): what counts is whether the branch's files still
  // hold what the round read (modulo non-behaviour changes).
  const own = new Set([...ownAt(reviewed), ...ownAt(head)]);
  const diffFiles = lines(git('diff', '--name-only', reviewed, head)).filter((f) => own.has(f));
  const { behavioural, commentOnly } = classifyDiff(reviewed, head, diffFiles);
  if (behavioural.length || dirty.length) {
    say(false, [
      last,
      `- not an ancestor of HEAD, and the branch's files differ from what it reviewed: ${behavioural.slice(0, 8).join(', ')}`,
      ...dirty,
    ]);
  }
  const extra = commentOnly.length ? ` (comment-only: ${commentOnly.slice(0, 5).join(', ')})` : '';
  say(true, [
    last,
    ...(reviewedGrade ? [`- review grade: ${reviewedGrade}`] : []),
    `- not an ancestor of HEAD (history rewritten), but the branch's behaviour is as reviewed${extra} (verify PR CI with ship-merge-guard.mjs before merging)`,
  ]);
}

const problems = [...dirty];
// The branch's own files, as the reviewed round saw them.
const own = new Set(ownAt(reviewed));
const since = lines(git('rev-list', '--first-parent', '--reverse', `${reviewed}..${head}`));
let baseMerges = 0;
let nonBehaviourCommits = 0;
const postCommentFiles = new Set();
for (const sha of since) {
  const parents = git('rev-list', '--parents', '-n', '1', sha).split(' ').slice(1);
  const subject = git('log', '-1', '--format=%s', sha);
  const fromBase = parents.length > 1 && tryGit('merge-base', '--is-ancestor', parents[1], base) !== null;
  const touched = lines(git('diff', '--name-only', parents[0], sha));
  if (!fromBase) {
    const { behavioural, commentOnly } = classifyDiff(parents[0], sha, touched);
    if (behavioural.length) {
      problems.push(`- ${sha.slice(0, 9)} ${subject} (not reviewed by any round: ${behavioural.slice(0, 5).join(', ')})`);
    } else {
      nonBehaviourCommits += 1;
      commentOnly.forEach((f) => postCommentFiles.add(f));
    }
    continue;
  }
  baseMerges += 1;
  const met = touched.filter((f) => own.has(f));
  const { behavioural, commentOnly } = classifyDiff(parents[0], sha, met);
  commentOnly.forEach((f) => postCommentFiles.add(f));
  if (behavioural.length) {
    problems.push(`- ${sha.slice(0, 9)} ${subject} (a merge of the base that touches the branch's files: ${behavioural.slice(0, 5).join(', ')})`);
  }
}
if (problems.length) {
  say(false, [last, ...problems]);
}
const notes = [];
if (baseMerges) notes.push(`${baseMerges} merge(s) of ${base} touching none of the branch's behaviour`);
if (nonBehaviourCommits) {
  const extra = postCommentFiles.size ? ` (comment-only: ${[...postCommentFiles].slice(0, 5).join(', ')})` : '';
  notes.push(`${nonBehaviourCommits} non-behaviour commit(s)${extra}`);
}
say(true, [
  last,
  ...(reviewedGrade ? [`- review grade: ${reviewedGrade}`] : []),
  notes.length
    ? `- since then: ${notes.join('; ')} (run pre-ship-check.mjs and verify PR CI with ship-merge-guard.mjs before merging)`
    : '- nothing since',
]);
