// `hexactra settings decision-model` (E62.15, #1412): shows and changes your own switch and default way of running, the deployment's
// settings (administrators) and the Test, over /api/me/decision-model and /api/admin/decision-model.
import { Command } from 'commander';
import { createCli } from '@marinoscar/platform-cli';
import { ApiClient } from '@marinoscar/platform-cli/api-client';
import { resetCliForTests } from '@marinoscar/platform-cli/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { APP_CLI_OPTIONS } from './app.js';
import { setConsoleApiFactory } from './console-api.js';
import { runsCommand } from './runs.command.js';
import { adminText, meText, parseAgentMode, parseOnOff, parsePolicyMode, policyModeText, settingsCommand, taskModeText, testText, type DecisionModelAdminView, type PolicyAgentModeView, type TaskAgentModeView } from './settings.command.js';

resetCliForTests();
createCli(APP_CLI_OPTIONS);

const ADMIN: DecisionModelAdminView = { enabled: true, backend: 'openai', model: 'gpt-6-luna', keyPresent: true, backends: [{ id: 'openai', label: 'OpenAI Decisions', models: [{ id: 'gpt-6-luna', label: 'GPT-6 Luna (decision model)' }], defaultModel: 'gpt-6-luna', keyProvider: 'openai' }] };

function fakeApi(routes: Record<string, unknown>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname.replace(/^\/api/, ''));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const key = `${method} ${path}`;
    if (!(key in routes)) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    const value = routes[key];
    return new Response(JSON.stringify({ data: typeof value === 'function' ? (value as (b: unknown) => unknown)(body) : value }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  setConsoleApiFactory(() => new ApiClient({ baseUrl: 'http://console.example.test/api', token: 'pat_test', fetch }));
  return calls;
}

async function run(...args: string[]): Promise<string> {
  const program = new Command().exitOverride();
  settingsCommand(program);
  runsCommand(program);
  let text = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    text += String(chunk);
    return true;
  });
  try {
    await program.parseAsync(['node', 'hexactra', ...args]);
  } finally {
    spy.mockRestore();
  }
  return text;
}

afterEach(() => setConsoleApiFactory(null));

describe('settings decision-model helpers', () => {
  it('says why it is off, or what a default task does', () => {
    expect(meText({ adminEnabled: false, available: false, enabled: true, defaultMode: 'compare' })).toContain('turned off by your administrator');
    expect(meText({ adminEnabled: true, available: false, enabled: true, defaultMode: 'compare' })).toContain('no key');
    expect(meText({ adminEnabled: true, available: true, enabled: false, defaultMode: 'standard' })).toContain('set --enabled on');
    expect(meText({ adminEnabled: true, available: true, enabled: true, defaultMode: 'compare' })).toContain('runs as compare');
  });

  it('prints the deployment settings with the key status, never a key', () => {
    expect(adminText(ADMIN)).toContain('OpenAI Decisions (openai)');
    expect(adminText(ADMIN)).toContain('key      set');
    expect(adminText({ ...ADMIN, keyPresent: false })).toContain('Organization AI keys');
    // E62.6: a Jev-format backend's key and settings are set on the Decision model page.
    const cf = { ...ADMIN, backend: 'cloudflare-clef', model: 'clef-flash', keyPresent: false, configured: false, backends: [...ADMIN.backends, { id: 'cloudflare-clef', label: 'Cloudflare Clef (Workers AI)', models: [{ id: 'clef-flash', label: 'Clef-Flash' }], defaultModel: 'clef-flash', keyProvider: 'cloudflare_clef', keySource: 'service_credential' as const }] };
    expect(adminText(cf)).toContain('add the Cloudflare Clef (Workers AI) key in Administration → Settings → Decision model');
    expect(adminText(cf)).toContain('settings missing');
  });

  it('prints a test as pass or fail, the code and the latency', () => {
    expect(testText({ ok: true, code: 'ok', latencyMs: 152, backend: 'openai', model: 'gpt-6-luna' })).toBe('pass  ok  152 ms  (openai gpt-6-luna)');
  });

  it('reads on and off only', () => {
    expect(parseOnOff(' ON ', '--enabled')).toBe(true);
    expect(parseOnOff('off', '--enabled')).toBe(false);
    expect(() => parseOnOff('yes', '--enabled')).toThrow('--enabled takes on or off');
  });
});

describe('hexactra settings decision-model', () => {
  it('shows your settings', async () => {
    const calls = fakeApi({ 'GET /me/decision-model': { adminEnabled: true, available: true, enabled: false, defaultMode: 'standard' } });
    expect(await run('settings', 'decision-model', 'show')).toContain('you            off');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /me/decision-model']);
  });

  it('changes only what was given', async () => {
    const calls = fakeApi({ 'PUT /me/decision-model': (b: unknown) => ({ adminEnabled: true, available: true, enabled: true, defaultMode: 'standard', ...(b as object) }) });
    expect(await run('settings', 'decision-model', 'set', '--enabled', 'on', '--default-mode', 'compare')).toContain('runs as compare');
    expect(calls).toEqual([{ method: 'PUT', path: '/me/decision-model', body: { enabled: true, defaultMode: 'compare' } }]);
  });

  it('refuses an unknown default mode before calling', async () => {
    const calls = fakeApi({});
    await expect(run('settings', 'decision-model', 'set', '--default-mode', 'turbo')).rejects.toThrow('--default-mode must be one of standard, decision_model, compare');
    expect(calls).toEqual([]);
    await expect(run('settings', 'decision-model', 'set')).rejects.toThrow('Give --enabled');
  });

  it('shows and changes the deployment settings', async () => {
    let calls = fakeApi({ 'GET /admin/decision-model': ADMIN });
    expect(await run('settings', 'decision-model', 'admin')).toContain('enabled  on');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    calls = fakeApi({ 'PUT /admin/decision-model': (b: unknown) => ({ ...ADMIN, ...(b as object) }) });
    expect(await run('settings', 'decision-model', 'admin', '--enabled', 'off', '--json')).toContain('"enabled": false');
    expect(calls).toEqual([{ method: 'PUT', path: '/admin/decision-model', body: { enabled: false } }]);
  });

  it('tests the backend', async () => {
    const calls = fakeApi({ 'POST /admin/decision-model/test': { ok: false, code: 'not_available', latencyMs: 0, backend: 'openai', model: 'gpt-6-luna' } });
    expect(await run('settings', 'decision-model', 'test')).toContain('fail  not_available  0 ms');
    expect(calls).toEqual([{ method: 'POST', path: '/admin/decision-model/test', body: {} }]);
  });
});

// E62.8 (#1403) and E62.16 (#1452): a policy's agent mode, a task's settings, and `--agent-mode` on `tasks run` and `runs start`.
const TASK_ID = '6f1c2f9e-0000-4000-8000-000000000001';
const POLICY_ID = '7a1c2f9e-0000-4000-8000-000000000002';
const TASK_MODE: TaskAgentModeView = { taskId: TASK_ID, safeToRunTwice: false, policy: { id: 'builtin:balanced', name: 'Balanced' }, effective: { mode: 'decision_model', source: 'user', reason: 'default' } };
const POLICY_MODE: PolicyAgentModeView = { policyId: 'builtin:balanced', policyName: 'Balanced', agentMode: 'default', effective: { mode: 'decision_model', source: 'user', reason: 'default' } };

describe('a policy agent mode and a task\'s settings (E62.16)', () => {
  it('reads the toggle words and the run modes', () => {
    expect(parsePolicyMode('on')).toBe('decision_model');
    expect(parsePolicyMode('OFF')).toBe('standard');
    expect(parsePolicyMode('default')).toBe('default');
    expect(parsePolicyMode('compare')).toBe('compare');
    expect(() => parsePolicyMode('sometimes')).toThrow('--mode takes default, on, off or compare');
    expect(parseAgentMode(undefined)).toBeUndefined();
    expect(parseAgentMode('decision_model')).toBe('decision_model');
    expect(() => parseAgentMode('on')).toThrow('--agent-mode must be one of standard, decision_model, compare');
    expect(taskModeText(TASK_MODE)).toContain('decision_model (from your settings)');
    expect(taskModeText({ ...TASK_MODE, effective: { mode: 'standard', source: 'policy' } })).toContain('standard (from the Balanced policy)');
    expect(policyModeText(POLICY_MODE)).toContain('Use my default');
  });

  it('shows and sets a policy mode by key and by name', async () => {
    let calls = fakeApi({ 'GET /agent-policies/builtin:balanced/decision-model': POLICY_MODE });
    expect(await run('settings', 'decision-model', 'policy', 'builtin:balanced')).toContain('Use my default');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /agent-policies/builtin:balanced/decision-model']);
    const mine = { ...POLICY_MODE, policyId: POLICY_ID, policyName: 'Fast', agentMode: 'decision_model' as const, effective: { mode: 'decision_model' as const, source: 'policy' as const } };
    calls = fakeApi({ 'GET /agent-policies': [{ id: 'builtin:balanced', name: 'Balanced', builtin: true }, { id: POLICY_ID, name: 'Fast', builtin: false }], [`PUT /agent-policies/${POLICY_ID}/decision-model`]: mine });
    expect(await run('settings', 'decision-model', 'policy', 'Fast', '--mode', 'on')).toContain('decision_model (from the Fast policy)');
    expect(calls[1]).toEqual({ method: 'PUT', path: `/agent-policies/${POLICY_ID}/decision-model`, body: { agentMode: 'decision_model' } });
  });

  it("shows a task's settings and sets Safe to run twice; the task has no --mode", async () => {
    let calls = fakeApi({ 'GET /tasks': [{ id: TASK_ID, name: 'Bills' }], [`GET /tasks/${TASK_ID}/decision-model`]: TASK_MODE });
    expect(await run('settings', 'decision-model', 'task', 'Bills')).toContain('Balanced');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /tasks', `GET /tasks/${TASK_ID}/decision-model`]);
    calls = fakeApi({ 'GET /tasks': [{ id: TASK_ID, name: 'Bills' }], [`PUT /tasks/${TASK_ID}/decision-model`]: { ...TASK_MODE, safeToRunTwice: true } });
    expect(await run('settings', 'decision-model', 'task', 'Bills', '--safe-to-run-twice', 'on')).toContain('safe to run twice  on');
    expect(calls[1]).toEqual({ method: 'PUT', path: `/tasks/${TASK_ID}/decision-model`, body: { safeToRunTwice: true } });
    calls = fakeApi({});
    await expect(run('settings', 'decision-model', 'task', 'Bills', '--mode', 'off')).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('sends --agent-mode on runs start, and nothing without it', async () => {
    let calls = fakeApi({ 'POST /runs': { id: 'r1', status: 'queued' } });
    await run('runs', 'start', 'Read the total', '--agent-mode', 'compare');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/runs', body: { goal: 'Read the total', agentMode: 'compare' } });
    calls = fakeApi({ 'POST /runs': { id: 'r2', status: 'queued' } });
    await run('runs', 'start', 'Read the total');
    expect(Object.keys(calls[0]!.body as object)).not.toContain('agentMode');
    calls = fakeApi({});
    await expect(run('runs', 'start', 'Read the total', '--agent-mode', 'turbo')).rejects.toThrow('--agent-mode must be one of');
    expect(calls).toEqual([]);
  });
});

// E62.12 (#1407): `hexactra tasks compare <task>` (Compare now) and `--stop`.
const PAIR = { id: 'c0000000-0000-4000-8000-000000000001', kind: 'paired', order: 'standard_first', status: 'first_running', stopReason: null, first: { runId: 'r1', mode: 'standard', status: 'queued' }, second: { runId: 'r2', mode: 'decision_model', status: null } } as const;

describe('tasks compare (E62.12)', () => {
  it('starts a paired comparison with the values given, and shows the second run queued', async () => {
    const calls = fakeApi({ 'GET /tasks': [{ id: TASK_ID, name: 'Bills' }], [`POST /tasks/${TASK_ID}/decision-model/compare`]: PAIR });
    const text = await run('tasks', 'compare', 'Bills', '--input', 'account=42');
    expect(calls[1]).toEqual({ method: 'POST', path: `/tasks/${TASK_ID}/decision-model/compare`, body: { inputs: { account: '42' } } });
    expect(text).toContain('first run running, second queued');
    expect(text).toContain("first   today's agent  r1  queued");
    expect(text).toContain('second  the decision model  r2  queued');
  });

  it('sends no inputs when none are given, and stops a comparison with --stop', async () => {
    let calls = fakeApi({ 'GET /tasks': [{ id: TASK_ID, name: 'Bills' }], [`POST /tasks/${TASK_ID}/decision-model/compare`]: PAIR });
    await run('tasks', 'compare', 'Bills', '--json');
    expect(calls[1]!.body).toEqual({});
    calls = fakeApi({ 'GET /tasks': [{ id: TASK_ID, name: 'Bills' }], [`POST /decision-model/comparisons/${PAIR.id}/stop`]: { ...PAIR, status: 'stopped', stopReason: 'owner_stopped' } });
    expect(await run('tasks', 'compare', 'Bills', '--stop', PAIR.id)).toContain('stopped (owner stopped)');
    expect(calls[1]).toMatchObject({ method: 'POST', path: `/decision-model/comparisons/${PAIR.id}/stop` });
  });
});

// E62.13 (#1408): `hexactra tasks compare <task> --report <comparison>` and `--modes`.
const SIDE = { exists: true, stopReason: 'finished', workingMs: 90_000, modelMs: 40_000, modelCalls: 12, inputTokens: 10_000, cachedInputTokens: 2_000, outputTokens: 1_000, costUsd: 0.12, costKnown: true, decisionModel: { calls: 0, failures: 0, inputTokens: 0, estimatedCostUsd: 0 }, steps: 6, deciders: { llm: 5, decision_model: 0, procedure: 0 }, handBacks: [], stalls: 2, escalations: 1, questions: 1, takeovers: 1, findings: [{ code: 'loop', severity: 'warn', title: 'x' }], timeline: [{ seq: 1, kind: 'action', action: 'click', ok: true, decider: 'llm' }] };
const REPORT = {
  comparison: { ...PAIR, status: 'done' },
  outputs: { declared: true, equal: false, keys: [{ key: 'total', label: 'Total', equal: true }, { key: 'due', label: 'Due date', equal: false }] },
  first: { ...SIDE, arm: 'first', mode: 'standard', runId: 'r1', status: 'succeeded' },
  second: { ...SIDE, arm: 'second', mode: 'decision_model', runId: 'r2', status: 'failed', stopReason: 'stalled', costKnown: false, decisionModel: { calls: 6, failures: 1, inputTokens: 3_500, estimatedCostUsd: 0.00035 }, deciders: { llm: 3, decision_model: 2, procedure: 2 }, handBacks: [{ reason: 'low_p', count: 2 }], timeline: [{ seq: 1, kind: 'action', action: 'navigate', ok: true, decider: 'procedure' }, { seq: 3, kind: 'action', action: 'click', ok: false, decider: 'decision_model' }] },
};

describe('tasks compare --report and --modes (E62.13)', () => {
  it('prints both runs side by side with the deciders, the estimate and the outputs', async () => {
    const calls = fakeApi({ 'GET /tasks': [{ id: TASK_ID, name: 'Bills' }], [`GET /decision-model/comparisons/${PAIR.id}/report`]: REPORT });
    const text = await run('tasks', 'compare', 'Bills', '--report', PAIR.id, '--steps');
    expect(calls[1]).toMatchObject({ method: 'GET', path: `/decision-model/comparisons/${PAIR.id}/report` });
    expect(text).toMatch(/outcome\s+succeeded \/ finished\s+failed \/ stalled/);
    expect(text).toMatch(/steps\s+6 \(LLM 5, decision model 0, procedure 0\)\s+6 \(LLM 3, decision model 2, procedure 2\)/);
    expect(text).toContain('6 calls, ~$0.0003 (estimate)');
    expect(text).toContain('≥$0.1200');
    expect(text).toContain('low p 2');
    expect(text).toContain('outputs: different (Due date)');
    expect(text).toContain('second run (Decision model) steps:');
    expect(text).toMatch(/3 {2}DM {4}click {2}FAILED/);
  });

  it("prints the task's runs per mode with the benchmark's words", async () => {
    const modes = { last: 6, standard: { runs: 3, succeeded: 3 }, decisionModel: { runs: 3, succeeded: 1 }, deltas: [{ measure: 'successRate', standard: 1, decisionModel: 0.333, verdict: 'within_noise' }, { measure: 'workingMs', standard: 110_000, decisionModel: 11_000, verdict: 'better' }, { measure: 'costUsd', standard: 0.1, decisionModel: 0.1, verdict: 'same' }] };
    const calls = fakeApi({ 'GET /tasks': [{ id: TASK_ID, name: 'Bills' }], [`GET /tasks/${TASK_ID}/decision-model/modes`]: modes });
    const text = await run('tasks', 'compare', 'Bills', '--modes', '--last', '20');
    expect(calls[1]).toMatchObject({ method: 'GET', path: `/tasks/${TASK_ID}/decision-model/modes` });
    expect(text).toContain('Over the newest 6 finished runs: Standard 3 (3 succeeded), Decision model 3 (1 succeeded)');
    expect(text).toMatch(/success rate\s+100%\s+33%\s+within noise/);
    expect(text).toMatch(/working time \(median\)\s+1\.8 min\s+11\.0 s\s+better/);
    expect(text).toMatch(/cost, LLM \(median\)\s+\$0\.1000\s+\$0\.1000\s+no change/);
  });
});
