#!/usr/bin/env node
// known-issues-filter.mjs: the entries of the known-issues file that cite a given set of files, newest first, no cap.
//
//   node known-issues-filter.mjs --known <known-issues.md> --files <list> [--findings-files <list>]
//
// <list> is a file with one repository path per line (the changed files; --findings-files adds the files the
// findings cite, often siblings outside the diff). Prints the file's opening paragraph, then every selected entry,
// newest first, then one count line. Also importable: selectKnownIssues() and renderKnownIssues().
//
// The known-issues file is one entry per line, `- <YYYY-MM-DD> · <file:line> · <the rule>`, oldest first. The
// Google lane sends the selection in the prompt, so it must be both complete and small. Matching on directory words
// or short stems kept almost every entry, and cutting the result to a character budget then kept only the oldest
// ones. Here an entry is kept only when it holds the exact relative path of a file, or its filename when that name
// is specific (stem of 6+ characters, not a generic stem, not a catalog/doc/json file), and nothing is cut.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Stems too common to identify one file on their own (6+ characters; shorter stems are already excluded).
const GENERIC_STEMS = new Set([
  'layout', 'helpers', 'constants', 'config', 'styles', 'schema', 'server', 'client', 'common', 'loading',
  'default', 'actions', 'context', 'provider', 'selectors', 'queries', 'mutations', 'messages', 'readme',
  'package', 'template', 'not-found', 'global-error', 'metadata', 'opengraph-image', 'sitemap',
]);
const NO_NAME_MATCH_EXT = new Set(['.po', '.md', '.json', '.snap', '.svg', '.png', '.jpg', '.webp']);
const ENTRY = /^- /;
const DATE = /^- (?:\[[^\]]*\] )?(\d{4}-\d{2}-\d{2})\b/;

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A path or a name counts only as a whole: `orders.ts` is not in `use-orders.ts`, `foo.ts` is not in `foo.tsx`.
const wholeWord = (s) => new RegExp(`(?<![\\w.-])${escape(s)}(?![\\w-])`, 'i');

export function matchersFor(files) {
  const out = new Map();
  for (const raw of files) {
    const file = String(raw).trim().replace(/^\.\//, '');
    if (!file) {
      continue;
    }
    out.set(file, wholeWord(file));
    const base = path.posix.basename(file);
    const ext = path.posix.extname(base);
    const stem = base.slice(0, base.length - ext.length).replace(/\.(test|spec|stories)$/, '');
    if (stem.length >= 6 && !GENERIC_STEMS.has(stem.toLowerCase()) && !NO_NAME_MATCH_EXT.has(ext.toLowerCase())) {
      out.set(base, wholeWord(base));
    }
  }
  return [...out.values()];
}

export function selectKnownIssues(knownText, files, findingsFiles = []) {
  const lines = String(knownText || '').split('\n');
  const firstEntry = lines.findIndex((l) => ENTRY.test(l));
  const header = (firstEntry === -1 ? lines : lines.slice(0, firstEntry)).join('\n').trim();
  const matchers = matchersFor([...files, ...findingsFiles]);
  const entries = [];
  let date = '0000-00-00';
  lines.forEach((line, index) => {
    if (!ENTRY.test(line)) {
      return;
    }
    // An undated entry takes the date of the entry above it: the file is appended in order.
    date = (line.match(DATE) || [])[1] || date;
    entries.push({ line, index, date, selected: matchers.some((m) => m.test(line)) });
  });
  const selected = entries
    .filter((e) => e.selected)
    .sort((a, b) => (a.date === b.date ? b.index - a.index : a.date < b.date ? 1 : -1))
    .map((e) => e.line);
  return { header, selected, total: entries.length };
}

export function renderKnownIssues(knownText, files, findingsFiles = []) {
  if (!String(knownText || '').trim()) {
    return '(none)';
  }
  const { header, selected, total } = selectKnownIssues(knownText, files, findingsFiles);
  const note = selected.length
    ? `(${selected.length} of ${total} entries kept: those citing the exact path or the specific filename of a file of this diff or of a finding, newest first; the others are omitted.)`
    : `(none of the ${total} entries cites a file of this diff or of a finding.)`;
  return [header, ...(selected.length ? ['', ...selected] : []), '', note].join('\n').trim();
}

function readList(file) {
  return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = {};
  for (let i = 2; i < process.argv.length; i += 2) {
    args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
  }
  if (!args.known || !args.files) {
    process.stderr.write('usage: node known-issues-filter.mjs --known <known-issues.md> --files <list> [--findings-files <list>]\n');
    process.exit(2);
  }
  const known = fs.existsSync(args.known) ? fs.readFileSync(args.known, 'utf8') : '';
  const findings = args['findings-files'] ? readList(args['findings-files']) : [];
  process.stdout.write(renderKnownIssues(known, readList(args.files), findings) + '\n');
}
