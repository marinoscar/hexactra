// E62.15 (#1412) against a real database: the decision model's settings. The administrator's routes (403 to anyone else, every change
// audited with who and old -> new, no switch-on without a key, closed codes for an unknown backend or model), the Test button (a planted
// key, provider message, address and owner content never reach the answer, a log line or the audit trail), the user's routes (their own
// only, refused while the administrator's switch is off, a sibling key of the namespace kept), and the kill switch read fresh.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { DECISION_BACKEND_TESTER, type DecisionBackendTester } from '../src/decision-model/decision-backend-tester';
import { DecisionKeyStatusService } from '../src/decision-model/decision-key-status';
import { DECISION_MODEL_SETTINGS_CHANGED_AUDIT_ACTION } from '../src/decision-model/decision-model-admin.service';
import { AgentModeService } from '../src/decision-model/resolve-agent-mode';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
let keys: DecisionKeyStatusService;
let modes: AgentModeService;
let tester: DecisionBackendTester;
const stamp = `${Date.now()}`;
const workerMode = process.env.JOBS_WORKER_MODE;

// Planted: a key, a provider's message, an address and owner content. None may appear in an answer, a log line or an audit row.
const KEY = 'sk-proj-PLANTEDdecisionKEY0123456789abcdef';
const PROVIDER_MESSAGE = 'Incorrect API key provided: sk-proj-PLANTED';
const URL_MARKER = 'https://api.openai.com/v1/decisions?leak=1';
const OWNER_CONTENT = 'Pay invoice 4111111111111111 for Jane';
const MARKERS = [KEY, PROVIDER_MESSAGE, URL_MARKER, OWNER_CONTENT, 'api.openai.com'];

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  keys = app.get(DecisionKeyStatusService, { strict: false });
  modes = app.get(AgentModeService, { strict: false });
  tester = app.get<DecisionBackendTester>(DECISION_BACKEND_TESTER, { strict: false });
});
afterAll(async () => {
  // Leave the deployment as every other spec expects it: off.
  if (app) {
    const admin = await login('cleanup', 'admin');
    await call(admin, 'PUT', '/admin/decision-model', { enabled: false, backend: 'openai', model: 'gpt-6-luna' });
  }
  await app?.close();
});

type Session = { token: string; userId: string };
async function login(name: string, role: 'contributor' | 'viewer' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `dm-${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
type Res<T> = { statusCode: number; data: T; code?: string; body: string };
async function call<T = Record<string, unknown>>(s: Session | null, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown): Promise<Res<T>> {
  const res = await app.inject({ method, url: `/api${url}`, headers: s ? { authorization: `Bearer ${s.token}` } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
  const body = res.body ? res.json<{ data?: T; code?: string; error?: { code?: string } }>() : undefined;
  return { statusCode: res.statusCode, data: body?.data as T, code: body?.code ?? body?.error?.code, body: res.body };
}

/** Everything written to stdout and stderr while `fn` runs (the API's log lines). */
async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  let output = '';
  const write = (chunk: unknown) => {
    output += String(chunk);
    return true;
  };
  const out = jest.spyOn(process.stdout, 'write').mockImplementation(write as never);
  const err = jest.spyOn(process.stderr, 'write').mockImplementation(write as never);
  try {
    return { result: await fn(), output };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

const withKey = (present: boolean) => {
  keys.source = { sourceForSystem: async () => (present ? 'org' : null) } as never;
};

describe('decision model settings', () => {
  let admin: Session;
  let owner: Session;
  let other: Session;
  let viewer: Session;

  beforeAll(async () => {
    admin = await login('admin', 'admin');
    owner = await login('owner');
    other = await login('other');
    viewer = await login('viewer', 'viewer');
  });

  it('answers the administrator routes to an administrator only', async () => {
    for (const [m, u, b] of [['GET', '/admin/decision-model', undefined], ['PUT', '/admin/decision-model', { enabled: true }], ['POST', '/admin/decision-model/test', {}]] as const) {
      expect([m, u, (await call(null, m, u, b)).statusCode]).toEqual([m, u, 401]);
      for (const s of [owner, viewer]) expect([m, u, (await call(s, m, u, b)).statusCode]).toEqual([m, u, 403]);
    }
    expect((await call(null, 'GET', '/me/decision-model')).statusCode).toBe(401);
  });

  it('starts off, with OpenAI Decisions and its model, and checks the key through the AI service without failing', async () => {
    const r = await call<Record<string, unknown>>(admin, 'GET', '/admin/decision-model');
    expect(r.statusCode).toBe(200);
    expect(r.data).toMatchObject({ enabled: false, backend: 'openai', model: 'gpt-6-luna' });
    expect(typeof r.data.keyPresent).toBe('boolean');
    expect((r.data.backends as unknown[])[0]).toEqual({ id: 'openai', label: 'OpenAI Decisions', models: [{ id: 'gpt-6-luna', label: expect.any(String) }], defaultModel: 'gpt-6-luna', keyProvider: 'openai', keySource: 'ai_provider', keyRequired: true, settings: [] });
    // E62.6 (#1401): the Jev-format backends follow.
    expect((r.data.backends as { id: string }[]).map((b) => b.id)).toEqual(['openai', 'cloudflare-clef', 'typesafe-jev', 'jev-self-hosted']);
    expect(await modes.isDecisionModelLive()).toBe(false);
  });

  it('refuses to switch on without a key, and an unknown backend, model or field, with a code', async () => {
    withKey(false);
    const noKey = await call(admin, 'PUT', '/admin/decision-model', { enabled: true });
    expect([noKey.statusCode, noKey.code]).toEqual([409, 'DECISION_MODEL_NO_KEY']);
    expect((await call<{ keyPresent: boolean }>(admin, 'GET', '/admin/decision-model')).data.keyPresent).toBe(false);
    const backend = await call(admin, 'PUT', '/admin/decision-model', { backend: 'https://evil.example.test/v1' });
    expect([backend.statusCode, backend.code]).toEqual([400, 'DECISION_BACKEND_UNKNOWN']);
    const model = await call(admin, 'PUT', '/admin/decision-model', { model: 'gpt-4o' });
    expect([model.statusCode, model.code]).toEqual([400, 'DECISION_MODEL_UNKNOWN']);
    expect((await call(admin, 'PUT', '/admin/decision-model', { endpoint: 'https://x.example.test' })).statusCode).toBe(400);
    expect((await call(admin, 'PUT', '/admin/decision-model', { enabled: 'yes' })).statusCode).toBe(400);
    expect((await call<{ enabled: boolean }>(admin, 'GET', '/admin/decision-model')).data.enabled).toBe(false);
  });

  it('hides the user settings while the administrator switch is off: 409 on a change, Standard for every run', async () => {
    const me = await call(owner, 'GET', '/me/decision-model');
    expect([me.statusCode, me.data]).toEqual([200, { adminEnabled: false, available: false, enabled: false, defaultMode: 'standard' }]);
    const put = await call(owner, 'PUT', '/me/decision-model', { enabled: true });
    expect([put.statusCode, put.code]).toEqual([409, 'DECISION_MODEL_OFF']);
    expect(await modes.resolveFor({ userId: owner.userId, policy: 'compare', run: 'decision_model' })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'admin_off' });
  });

  it('switches on with a key, audits who and old -> new, and the kill switch reads it fresh', async () => {
    withKey(true);
    const since = new Date();
    const on = await call<Record<string, unknown>>(admin, 'PUT', '/admin/decision-model', { enabled: true });
    expect([on.statusCode, on.data.enabled, on.data.keyPresent]).toEqual([200, true, true]);
    expect((await call<{ decisionModel: unknown }>(admin, 'GET', '/system-settings')).data.decisionModel).toEqual({ enabled: true, backend: 'openai', model: 'gpt-6-luna', cloudflareAccountId: '', selfHostedBaseUrl: '', selfHostedPrivate: false });
    const audit = await prisma.auditEvent.findMany({ where: { action: DECISION_MODEL_SETTINGS_CHANGED_AUDIT_ACTION, createdAt: { gte: since } } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUserId: admin.userId, targetType: 'system_settings', targetId: 'decisionModel' });
    expect(audit[0]!.meta).toEqual({ changed: ['enabled'], before: { enabled: false, backend: 'openai', model: 'gpt-6-luna' }, after: { enabled: true, backend: 'openai', model: 'gpt-6-luna' } });
    // A save that changes nothing writes no audit row.
    await call(admin, 'PUT', '/admin/decision-model', { enabled: true, backend: 'openai' });
    expect(await prisma.auditEvent.count({ where: { action: DECISION_MODEL_SETTINGS_CHANGED_AUDIT_ACTION, createdAt: { gte: since } } })).toBe(1);

    expect(await modes.isDecisionModelLive()).toBe(true);
    withKey(false);
    expect(await modes.isDecisionModelLive()).toBe(false);
    withKey(true);
    expect((await call(admin, 'PUT', '/admin/decision-model', { enabled: false })).statusCode).toBe(200);
    expect(await modes.isDecisionModelLive()).toBe(false);
    expect((await call(admin, 'PUT', '/admin/decision-model', { enabled: true })).statusCode).toBe(200);
    expect(await modes.isDecisionModelLive()).toBe(true);
  });

  it("lets a user change only their own settings, keeps a sibling key of the namespace, and resolves from them", async () => {
    withKey(true);
    // A sibling another feature keeps in the namespace (E62.3's `captureRounds`), and an unknown later one.
    await call(owner, 'GET', '/user-settings');
    const row = await prisma.userSettings.findUniqueOrThrow({ where: { userId: owner.userId } });
    await prisma.userSettings.update({ where: { userId: owner.userId }, data: { value: { ...(row.value as object), decisionModel: { captureRounds: true, laterKey: 'kept' } } } });

    expect((await call(owner, 'GET', '/me/decision-model')).data).toEqual({ adminEnabled: true, available: true, enabled: false, defaultMode: 'standard' });
    expect(await modes.resolveFor({ userId: owner.userId, policy: 'decision_model', run: null })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'user_off' });
    const put = await call(owner, 'PUT', '/me/decision-model', { enabled: true, defaultMode: 'compare' });
    expect([put.statusCode, put.data]).toEqual([200, { adminEnabled: true, available: true, enabled: true, defaultMode: 'compare' }]);
    expect((await call(owner, 'PUT', '/me/decision-model', { defaultMode: 'turbo' })).statusCode).toBe(400);
    expect((await call(owner, 'PUT', '/me/decision-model', { userId: other.userId, enabled: true })).statusCode).toBe(400);

    const stored = async () => ((await prisma.userSettings.findUniqueOrThrow({ where: { userId: owner.userId } })).value as { decisionModel: unknown }).decisionModel;
    expect(await stored()).toEqual({ captureRounds: true, laterKey: 'kept', enabled: true, defaultMode: 'compare' });
    // Another settings write through the platform keeps the namespace whole.
    expect((await call(owner, 'PATCH', '/user-settings', { theme: 'dark' })).statusCode).toBe(200);
    expect(await stored()).toEqual({ captureRounds: true, laterKey: 'kept', enabled: true, defaultMode: 'compare' });

    expect(await modes.resolveFor({ userId: owner.userId, policy: 'default', run: null })).toEqual({ mode: 'compare', source: 'user', reason: 'default' });
    expect(await modes.resolveFor({ userId: owner.userId, policy: 'standard', run: null })).toEqual({ mode: 'standard', source: 'policy' });
    expect(await modes.resolveFor({ userId: owner.userId, policy: 'standard', run: 'decision_model' })).toEqual({ mode: 'decision_model', source: 'run' });

    // The other user is untouched: their own defaults, Standard.
    expect((await call(other, 'GET', '/me/decision-model')).data).toEqual({ adminEnabled: true, available: true, enabled: false, defaultMode: 'standard' });
    expect(await modes.resolveFor({ userId: other.userId, policy: 'compare', run: null })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'user_off' });

    // Turning the user switch off keeps the default way of running for when it is turned back on.
    await call(owner, 'PUT', '/me/decision-model', { enabled: false });
    expect(await stored()).toEqual({ captureRounds: true, laterKey: 'kept', enabled: false, defaultMode: 'compare' });
  });

  it('tests the backend with codes and timings only: a planted key, provider message, address and content never leave the tester', async () => {
    withKey(true);
    const since = new Date();
    // The bound tester is E62.6's dispatcher; its routing by backend is proven in decision-model-jev.db.spec.ts.
    const leaky = jest.spyOn(tester, 'test');
    leaky.mockResolvedValueOnce({ ok: false, code: 'rejected', latencyMs: 41, message: PROVIDER_MESSAGE, key: KEY, url: URL_MARKER, echo: OWNER_CONTENT } as never);
    const rejected = await captureOutput(() => call<Record<string, unknown>>(admin, 'POST', '/admin/decision-model/test', { backend: 'openai', model: 'gpt-6-luna' }));
    expect(rejected.result.data).toEqual({ ok: false, code: 'rejected', latencyMs: 41, backend: 'openai', model: 'gpt-6-luna' });

    leaky.mockRejectedValueOnce(new Error(`${PROVIDER_MESSAGE} at ${URL_MARKER} for ${OWNER_CONTENT} with ${KEY}`));
    const thrown = await captureOutput(() => call<Record<string, unknown>>(admin, 'POST', '/admin/decision-model/test', {}));
    expect(thrown.result.data).toMatchObject({ ok: false, code: 'failed' });

    leaky.mockResolvedValueOnce({ ok: true, code: KEY, latencyMs: 7 } as never);
    const oddCode = await captureOutput(() => call<Record<string, unknown>>(admin, 'POST', '/admin/decision-model/test', {}));
    expect(oddCode.result.data).toMatchObject({ ok: false, code: 'failed', latencyMs: 7 });

    leaky.mockResolvedValueOnce({ ok: true, code: 'ok', latencyMs: 152 });
    const passed = await call<Record<string, unknown>>(admin, 'POST', '/admin/decision-model/test', {});
    expect(passed.data).toEqual({ ok: true, code: 'ok', latencyMs: 152, backend: 'openai', model: 'gpt-6-luna' });
    leaky.mockRestore();

    const audit = JSON.stringify(await prisma.auditEvent.findMany({ where: { createdAt: { gte: since }, OR: [{ actorUserId: admin.userId }, { action: { startsWith: 'decision_model' } }] } }));
    for (const where of [rejected.result.body, rejected.output, thrown.result.body, thrown.output, oddCode.result.body, oddCode.output, audit]) {
      for (const marker of MARKERS) expect([marker, where.includes(marker)]).toEqual([marker, false]);
    }

    // No key: the tester is not called.
    withKey(false);
    const called = jest.spyOn(tester, 'test');
    expect((await call(admin, 'POST', '/admin/decision-model/test', {})).data).toMatchObject({ ok: false, code: 'no_key' });
    expect(called).not.toHaveBeenCalled();
    called.mockRestore();
    expect((await call(admin, 'POST', '/admin/decision-model/test', { backend: 'nope' })).data).toMatchObject({ ok: false, code: 'unknown_backend' });
    expect((await call(admin, 'POST', '/admin/decision-model/test', { url: URL_MARKER })).statusCode).toBe(400);
  });

  it('switches off as a kill switch that keeps every choice', async () => {
    withKey(true);
    await call(owner, 'PUT', '/me/decision-model', { enabled: true });
    expect(await modes.resolveFor({ userId: owner.userId, policy: 'default', run: null })).toEqual({ mode: 'compare', source: 'user', reason: 'default' });
    expect((await call(admin, 'PUT', '/admin/decision-model', { enabled: false })).statusCode).toBe(200);
    expect(await modes.isDecisionModelLive()).toBe(false);
    expect(await modes.resolveFor({ userId: owner.userId, policy: 'default', run: 'compare' })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'admin_off' });
    expect((await call(owner, 'GET', '/me/decision-model')).data).toEqual({ adminEnabled: false, available: false, enabled: true, defaultMode: 'compare' });
  });
});
