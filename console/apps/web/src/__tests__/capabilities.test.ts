// Capability parity, web side (packages/shared/capabilities.json): every web
// route a capability names is declared, and the web app calls at least one of
// that capability's REST operations.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { CAPABILITIES, type CapabilitySurface } from '@app/shared';
import { describe, expect, it } from 'vitest';

const values = (s: CapabilitySurface): readonly string[] => (typeof s === 'string' ? [s] : 'none' in s ? [] : s);
const src = join(__dirname, '..');
const read = (p: string) => readFileSync(join(src, p), 'utf8');
const tsx = (dir: string) => readdirSync(join(src, dir)).filter((f) => /\.tsx?$/.test(f)).map((f) => read(join(dir, f)));

const routeSources = [read('App.tsx'), ...tsx('slices')].join('\n');
const declared = new Set([...routeSources.matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => `/${m[1]}`));
// The index route has no `path`: it is `/` (Home).
if (/<Route\s+index\b/.test(routeSources)) declared.add('/');
// The pages, their components (the task list's hook and actions), the live stream, the agent policy client (src/policies/api.ts
// holds every policy call), the schedule editor's preview hook, the task form's client (src/taskForm/api.ts) the memories client (src/memories/api.ts) the secrets client (src/secrets/api.ts) the task outputs table (src/taskOutputs) the connections client (src/connections), the diagnostics panel (src/diagnostics, E50.14), the web search client (src/webSearch, E50.14), the batch runs (src/batches, E51.1), the email triggers (src/mailTriggers) the usage client (src/usage, #734) the benchmarks client (src/benchmarks, #743) the Knowledge Graph client (src/kgraph, E46.20) and the guided sign-in client (src/fleet, E48.4) and the task improver client (src/taskImprover, E52.9) and the agent files client (src/files, E57.5) and the task export and import client (src/taskTransfer, #1257) and the weekly review client (src/runReview, E59.7) and the decision model client (src/decisionModel, E62.15, E62.8).
const calls = [...tsx('pages'), ...tsx('components'), ...tsx('policies'), ...tsx('schedule'), ...tsx('taskForm'), ...tsx('memories'), ...tsx('skills'), ...tsx('secrets'), ...tsx('taskOutputs'), ...tsx('taskHealth'), ...tsx('connections'), ...tsx('diagnostics'), ...tsx('webSearch'), ...tsx('mailTriggers'), ...tsx('deliveries'), ...tsx('usage'), ...tsx('benchmarks'), ...tsx('kgraph'), ...tsx('fleet'), ...tsx('taskImprover'), ...tsx('batches'), ...tsx('runAnalytics'), ...tsx('runReview'), ...tsx('files'), ...tsx('taskTransfer'), ...tsx('decisionModel'), read('live.ts'), read('api.ts')].join('\n');

/** `/api/runs/{id}/cancel` → a pattern for the call `` `/runs/${...}/cancel` `` or `'/runs'`. */
function callPattern(op: string): RegExp {
  const path = op.split(' ')[1]!.replace(/^\/api/, '');
  const body = path
    .split(/\{[^}]+\}/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\$\\{[^}]+\\}');
  return new RegExp(`[\`'"]${body}(?:[\`'"?]|\\$\\{)`);
}

describe('capability parity (web)', () => {
  const onWeb = CAPABILITIES.filter((c) => values(c.web).length > 0);

  it('declares every web route a capability names', () => {
    expect(onWeb.flatMap((c) => values(c.web).filter((r) => !declared.has(r)).map((r) => `${c.id}: ${r}`))).toEqual([]);
  });

  it('calls at least one REST operation of each capability it shows', () => {
    expect(onWeb.filter((c) => !c.rest.some((op) => callPattern(op).test(calls))).map((c) => c.id)).toEqual([]);
  });
});
