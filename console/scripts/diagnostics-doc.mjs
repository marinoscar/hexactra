#!/usr/bin/env node
// Writes the generated table of diagnostic codes and their remedies in docs/web-search.md from the one source the API, the web
// app and the CLI read (packages/shared/diagnostics.json), between the diagnostics-codes markers (E50.16, #986), so the table
// cannot drift from the remedy table. `--check` only compares and exits 1 when the document is stale (run in CI by
// .github/workflows/console.yml). It also writes the table of connection problems in docs/connections.md from
// packages/shared/connection-problems.js (E58.17, #1245), between the connection-problems markers.
//
//   node scripts/diagnostics-doc.mjs [--check]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const docPath = join(root, 'docs', 'web-search.md');
const sourcePath = join(root, 'packages', 'shared', 'diagnostics.json');
const START = '<!-- diagnostics-codes:start (generated from packages/shared/diagnostics.json by `npm run docs:diagnostics`; do not edit) -->';
const END = '<!-- diagnostics-codes:end -->';

const WHO = { owner: 'You (the owner)', admin: 'Your administrator' };
const WHERE = {
  settings: 'Connections and tools',
  admin: 'Administration',
  provider_console: "The provider's own console",
  web_search: 'Connections and tools, Web search',
};

/** One table cell: no line break, and a `|` escaped so it cannot end the cell. */
const cell = (s) => String(s ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();

export function renderCodesMarkdown(table) {
  const codes = Object.entries(table.codes ?? {});
  const rows = codes.map(([code, e]) => `| \`${code}\` | ${cell(e.title)} | ${cell(e.remedy)} | ${cell(WHO[e.who] ?? e.who)} | ${cell(e.link ? (WHERE[e.link] ?? e.link) : '')} |`);
  return [
    `${codes.length} codes. A report names the code; the web app's diagnostics panel and the CLI print these words.`,
    '',
    '| Code | Title | What to do | Who can fix it | Where |',
    '|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

/** The table of connection problems (E58.17): code, chip, headline, fix and button, for an administrator and for anyone else. */
export function renderProblemsMarkdown(problems, connectionProblem) {
  const ACTIONS = { reconnect: 'Reconnect', test: 'Test again', resume: 'Switch on', change_capabilities: 'Change what it can do', provider_console: "The provider's console", admin_settings: 'Open admin settings', none: '' };
  const rows = Object.entries(problems).map(([code, e]) => {
    const p = connectionProblem(code, { provider: 'google', admin: true });
    return `| \`${code}\` | ${cell(e.chip)} | ${cell(p.headline)} | ${cell(p.fix)} | ${cell(ACTIONS[e.action] ?? e.action)} | ${e.who === 'admin' ? 'Administrator' : 'Owner'} |`;
  });
  return [
    `${rows.length} codes. Shown with Google as the provider; a fix only an administrator can make reads "Ask your administrator to fix it." to anyone else, with no button.`,
    '',
    '| Code | Chip | What happened | What to do | Button | Who |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

/** Writes (or, with --check, compares) the generated block between `start` and `end` of one document. */
function generate(docPath, start, end, body, name) {
  const doc = readFileSync(docPath, 'utf8');
  const a = doc.indexOf(start);
  const b = doc.indexOf(end);
  if (a < 0 || b < a) {
    console.error(`${name}: the markers are missing:\n${start}\n${end}`);
    process.exit(1);
  }
  const next = `${doc.slice(0, a + start.length)}\n\n${body}\n${doc.slice(b)}`;
  if (process.argv.includes('--check')) {
    if (next !== doc) {
      console.error(`${name} is stale: run \`npm run docs:diagnostics\` (from console/).`);
      process.exit(1);
    }
    console.log(`ok   ${name} matches its source`);
  } else {
    writeFileSync(docPath, next);
    console.log(next === doc ? `${name} was up to date` : `wrote ${name}`);
  }
}

const table = JSON.parse(readFileSync(sourcePath, 'utf8'));
generate(docPath, START, END, renderCodesMarkdown(table), 'docs/web-search.md');

const require = createRequire(import.meta.url);
const { CONNECTION_PROBLEMS, connectionProblem } = require(join(root, 'packages', 'shared', 'connection-problems.js'));
generate(
  join(root, 'docs', 'connections.md'),
  '<!-- connection-problems:start (generated from packages/shared/connection-problems.js by `npm run docs:diagnostics`; do not edit) -->',
  '<!-- connection-problems:end -->',
  renderProblemsMarkdown(CONNECTION_PROBLEMS, connectionProblem),
  'docs/connections.md',
);
