// `hexactra settings decision-model` (E62.15, #1412): shows and changes your own switch and default way of running, the deployment's
// settings (administrators) and the Test, over /api/me/decision-model and /api/admin/decision-model.
import { Command } from 'commander';
import { createCli } from '@marinoscar/platform-cli';
import { ApiClient } from '@marinoscar/platform-cli/api-client';
import { resetCliForTests } from '@marinoscar/platform-cli/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { APP_CLI_OPTIONS } from './app.js';
import { setConsoleApiFactory } from './console-api.js';
import { adminText, meText, parseOnOff, settingsCommand, testText, type DecisionModelAdminView } from './settings.command.js';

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
    expect(adminText({ ...ADMIN, keyPresent: false })).toContain('Organization keys');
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
