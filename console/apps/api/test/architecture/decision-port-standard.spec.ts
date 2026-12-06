// Standard can't reach DecisionPort (E62.8, #1403; console AGENTS.md "Decision model" rule 1, decision record "Standard is
// byte-identical"). Three links, each checked here:
//   1. A run's mode reaches the runner only through its policy snapshot, and `snapshotDecisionModelOf` writes NO `decisionModel` field
//      for Standard (the mode `standard`, or forced to Standard by a switch or a missing key).
//   2. The runner host binds a decision port only through `decisionPortFor` (runner/host/decision-port.ts), which returns null for a
//      snapshot without that field and never calls the factory.
//   3. No other file of the API outside `src/decision-model/` (where the backend adapter lives, E62.5) names `DecisionPort`: so no runner
//      path can get a port around `decisionPortFor`. The rule is a function over (file, source) pairs, so this spec also proves it FIRES.
// `agent-mode.db.spec.ts` closes the loop on a real database: a Standard run's actual snapshot has no field and binds no port.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import type { DecisionPort } from '@marinoscar/hexactra-agent';

import { resolveAgentMode, type ResolveAgentModeInput } from '../../src/decision-model/resolve-agent-mode';
import { readSnapshotDecisionModel, snapshotDecisionModelOf } from '../../src/decision-model/run-agent-mode.service';
import { decisionPortFor } from '../../src/runner/host/decision-port';

const CONSOLE = join(__dirname, '../../../..');
const API_SRC = join(CONSOLE, 'apps/api/src');
const ALLOWED = [/^apps\/api\/src\/decision-model\//, /^apps\/api\/src\/runner\/host\/decision-port\.ts$/];
const NAMES_PORT = /\bDecisionPort\b/;

/** Every violation in one file (`rel` is its path under console/, forward slashes). */
export function violations(rel: string, source: string): string[] {
  if (ALLOWED.some((r) => r.test(rel))) return [];
  return NAMES_PORT.test(source) ? [`${rel}: names DecisionPort; the runner binds one only through decisionPortFor (runner/host/decision-port.ts), which a Standard snapshot never passes`] : [];
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(p) ? [p] : [];
  });
}
const posix = (p: string) => p.split(sep).join('/');

const port: DecisionPort = { ask: async () => null, label: () => 'fake' };

describe('Standard cannot reach DecisionPort (E62.8)', () => {
  it('no API file outside the decision model and decisionPortFor names DecisionPort', () => {
    const files = walk(API_SRC);
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((p) => violations(posix(relative(CONSOLE, p)), readFileSync(p, 'utf8')))).toEqual([]);
  });

  it('the rule fires on a runner file that would bind a port around decisionPortFor', () => {
    expect(violations('apps/api/src/runner/host/model-port.ts', "import type { DecisionPort } from '@marinoscar/hexactra-agent';")).toHaveLength(1);
    expect(violations('apps/api/src/runner/goal-runner.service.ts', 'const decision: DecisionPort = adapter;')).toHaveLength(1);
    expect(violations('apps/api/src/runner/host/decision-port.ts', 'export function decisionPortFor(): DecisionPort | null')).toEqual([]);
    expect(violations('apps/api/src/decision-model/openai-decisions.adapter.ts', 'class OpenAiDecisions implements DecisionPort {}')).toEqual([]);
  });

  it('decisionPortFor reads only the snapshot: no field, a malformed or a Standard one binds nothing and never calls the factory', () => {
    const make = jest.fn(() => port);
    for (const snapshot of [null, undefined, {}, { decisionModel: undefined }, { decisionModel: { mode: 'standard', source: 'policy' } }, { decisionModel: { mode: 'decision_model', source: 'page' } }, { decisionModel: 'decision_model' }]) {
      expect(decisionPortFor(snapshot as never, make)).toBeNull();
    }
    expect(make).not.toHaveBeenCalled();
    expect(decisionPortFor({ decisionModel: { mode: 'decision_model', source: 'policy' } }, make)).toBe(port);
    // A run of a comparison (E62.12) carries its concrete mode with its comparison and arm; a snapshot written before E62.16 (source `task`) still reads.
    expect(decisionPortFor({ decisionModel: { mode: 'decision_model', source: 'task', comparisonId: '00000000-0000-4000-8000-000000000001', arm: 'second' } }, make)).toBe(port);
    expect(make).toHaveBeenCalledTimes(2);
    // `compare` is never a mode the runner runs (E62.12): a stray one binds nothing.
    expect(decisionPortFor({ decisionModel: { mode: 'compare', source: 'run' } }, make)).toBeNull();
    expect(make).toHaveBeenCalledTimes(2);
  });

  it('every resolution to Standard writes no snapshot field, so it binds no port', () => {
    const on = { admin: { enabled: true, keyPresent: true }, user: { enabled: true, defaultMode: 'decision_model' as const } };
    const standard: ResolveAgentModeInput[] = [
      { ...on, admin: { enabled: false, keyPresent: true }, policy: 'decision_model', run: 'decision_model' },
      { ...on, admin: { enabled: true, keyPresent: false }, policy: 'decision_model', run: 'compare' },
      { ...on, user: { enabled: false, defaultMode: 'decision_model' }, policy: 'decision_model', run: 'decision_model' },
      { ...on, policy: 'standard', run: null },
      { ...on, policy: null, run: 'standard' },
      { ...on, user: { enabled: true, defaultMode: 'standard' }, policy: 'default', run: null },
      { ...on, user: { enabled: true, defaultMode: 'standard' }, policy: null, run: null },
    ];
    const make = jest.fn(() => port);
    for (const input of standard) {
      const resolved = resolveAgentMode(input);
      expect(resolved.mode).toBe('standard');
      const field = snapshotDecisionModelOf(resolved);
      expect(field).toBeUndefined();
      expect(decisionPortFor(field ? { decisionModel: field } : {}, make)).toBeNull();
    }
    expect(make).not.toHaveBeenCalled();
    expect(readSnapshotDecisionModel({ decisionModel: snapshotDecisionModelOf(resolveAgentMode({ ...on, policy: 'default', run: null })) })).toEqual({ mode: 'decision_model', source: 'user' });
  });
});
