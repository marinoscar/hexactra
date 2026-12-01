// The db tier: a task as a JSON file and back (#1257). Export writes the task's own settings and never a secret, a sensitive value, a
// token or an id of this console; import always creates a new task, checked like the task form, with its schedules and deliveries off;
// an account, a memory or an own policy is matched by name, and what is not found is named in the notes. A bad file writes nothing.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { CapabilityProviderRegistry } from '../src/connections/capability-provider.registry';
import { ConnectionProviderRegistry } from '../src/connections/connection-provider.registry';
import { FakeCapabilityProvider } from '../src/connections/testing';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { importedName } from '../src/task-transfer/task-file';

let app: NestFastifyApplication;
let prisma: PrismaService;
process.env.SECRETS_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString('base64');
const stamp = `${Date.now()}`;
const workerMode = process.env.JOBS_WORKER_MODE;
const fake = new FakeCapabilityProvider('google');
let savedProvider: ReturnType<CapabilityProviderRegistry['get']>;

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  const registry = app.get(CapabilityProviderRegistry);
  savedProvider = registry.get('google');
  registry.register(fake);
});
afterAll(async () => {
  const registry = app?.get(CapabilityProviderRegistry);
  if (savedProvider) registry?.register(savedProvider);
  else registry?.unregister('google');
  await app?.close();
});

interface Session {
  token: string;
  userId: string;
  email: string;
}
async function login(name: string): Promise<Session> {
  const email = `xfer-${name}-${stamp}@example.test`;
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id, email };
}
async function call<T = unknown>(s: Session, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${s.token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const json = res.body && String(res.headers['content-type'] ?? '').includes('json') ? (res.json() as { data?: T; code?: string; details?: { path?: string } }) : {};
  return { status: res.statusCode, data: (json.data ?? json) as T, code: json.code ?? '', details: json.details, raw: res };
}
async function connect(s: Session, label: string) {
  const caps = ['mail_read', 'mail_send', 'docs_read', 'docs_write'] as const;
  const scopes = app.get(ConnectionProviderRegistry).get('google')?.scopesFor(caps) ?? [];
  return prisma.connection.create({ data: { userId: s.userId, provider: 'google', accountId: `acct-${label}-${s.userId}`, accountEmail: `${label.toLowerCase()}-${stamp}@example.test`, label, capabilities: [...caps], grantedScopes: scopes } });
}

type TaskFile = { format: string; formatVersion: number; task: Record<string, unknown> & { name: string; schedules: unknown[]; deliveries: { kind: string; config: Record<string, unknown> }[]; parameters: { key: string; default?: unknown }[] } };
type Imported = { taskId: string; name: string; notes: { code: string; message: string }[]; deliveries: { id: string; kind: string; signingSecret: string | null }[] };

/** An owner with a task that has every kind of thing a file carries. */
async function richTask(s: Session) {
  const work = await connect(s, 'Work');
  const memory = await prisma.memory.create({ data: { userId: s.userId, kind: 'person', label: 'My landlord', attributes: { phone: '555-010-7788' }, source: 'owner' } });
  const policy = await call<{ id: string }>(s, 'POST', '/api/agent-policies/builtin:economy/duplicate', { name: `Careful ${stamp}` });
  expect(policy.status).toBe(201);
  const made = await call<{ id: string }>(s, 'POST', '/api/tasks', {
    name: 'Pay the rent',
    goal: 'Send **{{Amount}}** to {{Landlord Phone}} on {{Due Date}} with the code {{Pin}}.',
    allowedDomains: ['bank.example.test'],
    confirmRiskyActions: true,
    recordVideo: true,
    policyId: policy.data.id,
    parameters: [
      { key: 'amount', label: 'Amount', type: 'money', default: { value: '1200' } },
      { key: 'landlord_phone', label: 'Landlord Phone', type: 'phone', default: { memory: { id: memory.id, attribute: 'phone' } } },
      { key: 'due_date', label: 'Due Date', type: 'date', required: false },
      { key: 'pin', label: 'Pin', sensitive: true },
    ],
    outputs: [{ label: 'Confirmation number' }],
    schedules: [{ cron: '0 9 1 * *', timezone: 'America/Costa_Rica', inputs: { due_date: '2026-12-01' } }],
  });
  expect(made.status).toBe(201);
  const taskId = made.data.id;
  for (const d of [
    { kind: 'email', config: { via: { connectionId: work.id }, to: ['landlord@example.test'], attach: { pdf: true, json: false, screenshots: 'none' } } },
    { kind: 'webhook', config: { url: 'https://hooks.example.test/rent' } },
  ]) {
    const r = await call(s, 'POST', `/api/tasks/${taskId}/deliveries`, { ...d, enabled: false });
    expect(r.status).toBe(201);
  }
  return { taskId, work, memory };
}

describe('export', () => {
  it('writes the task, its parameters, schedules and deliveries, with no id of this console and no secret', async () => {
    const s = await login('export');
    const { taskId, work, memory } = await richTask(s);
    const res = await call<TaskFile>(s, 'GET', `/api/tasks/${taskId}/export`);
    expect(res.status).toBe(200);
    expect(String(res.raw.headers['content-disposition'])).toBe('attachment; filename="Pay the rent.hexactra-task.json"');
    const file = JSON.parse(res.raw.body) as TaskFile;
    expect(file).toMatchObject({ format: 'hexactra.task', formatVersion: 1, task: { name: 'Pay the rent', allowedDomains: ['bank.example.test'], confirmRiskyActions: true, recordVideo: true } });
    expect(file.task.parameters.find((p) => p.key === 'amount')?.default).toEqual({ value: '1200' });
    expect(file.task.parameters.find((p) => p.key === 'landlord_phone')?.default).toEqual({ memory: { label: 'My landlord', attribute: 'phone' } });
    expect(file.task.schedules).toEqual([expect.objectContaining({ cron: '0 9 1 * *', timezone: 'America/Costa_Rica', inputs: { due_date: '2026-12-01' } })]);
    expect(file.task.deliveries[0]!.config.via).toEqual({ connection: { provider: 'google', label: 'Work' } });
    // Nothing that identifies a row of this console, and nothing secret.
    const text = res.raw.body;
    for (const id of [taskId, work.id, memory.id, s.userId]) expect(text).not.toContain(id);
    expect(text).not.toMatch(/whsec_|"connectionId"|"hostId"|"userId"|"id":/);
    expect(text).not.toContain('555-010-7788');
  });

  it("is refused for another owner's task", async () => {
    const owner = await login('owner');
    const other = await login('other');
    const made = await call<{ id: string }>(owner, 'POST', '/api/tasks', { name: 'Mine', goal: 'Check the bill' });
    expect((await call(other, 'GET', `/api/tasks/${made.data.id}/export`)).status).toBe(404);
  });
});

describe('import', () => {
  it('round trip: a new task with the same settings, a new name, its schedules and deliveries off, and a new webhook secret', async () => {
    const s = await login('round');
    const { taskId } = await richTask(s);
    const file = JSON.parse((await call(s, 'GET', `/api/tasks/${taskId}/export`)).raw.body) as TaskFile;
    const res = await call<Imported>(s, 'POST', '/api/tasks/import', file);
    expect(res.status).toBe(201);
    const imported = res.data;
    expect(imported.name).toBe('Pay the rent (imported)');
    expect(imported.taskId).not.toBe(taskId);
    const task = await prisma.task.findUniqueOrThrow({ where: { id: imported.taskId } });
    const original = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    expect({ goal: task.goal, allowedDomains: task.allowedDomains, confirmRiskyActions: task.confirmRiskyActions, recordVideo: task.recordVideo, policyRef: task.policyRef, parameters: task.parameters, outputs: task.outputs }).toEqual({
      goal: original.goal,
      allowedDomains: original.allowedDomains,
      confirmRiskyActions: original.confirmRiskyActions,
      recordVideo: original.recordVideo,
      policyRef: original.policyRef,
      parameters: original.parameters,
      outputs: original.outputs,
    });
    const schedules = await prisma.taskSchedule.findMany({ where: { taskId: imported.taskId } });
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({ cron: '0 9 1 * *', timezone: 'America/Costa_Rica', enabled: false });
    const deliveries = await prisma.taskDelivery.findMany({ where: { taskId: imported.taskId }, orderBy: { position: 'asc' } });
    expect(deliveries.map((d) => [d.kind, d.enabled])).toEqual([
      ['email', false],
      ['webhook', false],
    ]);
    expect(imported.deliveries.find((d) => d.kind === 'webhook')?.signingSecret).toMatch(/^whsec_/);
    expect(imported.notes.map((n) => n.code).sort()).toEqual(['deliveries_off', 'renamed', 'schedules_off', 'webhook_secret']);
    // Importing again names it "(imported 2)".
    expect((await call<Imported>(s, 'POST', '/api/tasks/import', file)).data.name).toBe('Pay the rent (imported 2)');
  });

  it("on another owner's console: what is not found by name is left out, said in the notes, and nothing of the first owner is used", async () => {
    const a = await login('from');
    const { taskId } = await richTask(a);
    const file = JSON.parse((await call(a, 'GET', `/api/tasks/${taskId}/export`)).raw.body) as TaskFile;
    const b = await login('to');
    const res = await call<Imported>(b, 'POST', '/api/tasks/import', file);
    expect(res.status).toBe(201);
    expect(res.data.name).toBe('Pay the rent');
    const codes = res.data.notes.map((n) => n.code);
    expect(codes).toEqual(expect.arrayContaining(['memory_missing', 'account_missing', 'policy_missing', 'schedules_off', 'deliveries_off']));
    const task = await prisma.task.findUniqueOrThrow({ where: { id: res.data.taskId } });
    expect(task.userId).toBe(b.userId);
    expect(task.policyRef).toBeNull();
    const phone = (task.parameters as { key: string; default?: unknown }[]).find((p) => p.key === 'landlord_phone');
    expect(phone?.default).toBeUndefined();
    const email = await prisma.taskDelivery.findFirstOrThrow({ where: { taskId: res.data.taskId, kind: 'email' } });
    // The account was not found: it sends from the console's own email, and it is off.
    expect((email.config as { via: unknown }).via).toBe('console');
    expect(email.connectionId).toBeNull();
    expect(email.enabled).toBe(false);
  });

  it('matches an account, a memory and a policy by name on another console', async () => {
    const a = await login('match-a');
    const { taskId } = await richTask(a);
    const file = JSON.parse((await call(a, 'GET', `/api/tasks/${taskId}/export`)).raw.body) as TaskFile;
    const b = await login('match-b');
    const work = await connect(b, 'Work');
    const memory = await prisma.memory.create({ data: { userId: b.userId, kind: 'person', label: 'My landlord', attributes: { phone: '555-010-9999' }, source: 'owner' } });
    const policy = await call<{ id: string }>(b, 'POST', '/api/agent-policies/builtin:economy/duplicate', { name: `Careful ${stamp}` });
    const res = await call<Imported>(b, 'POST', '/api/tasks/import', file);
    expect(res.status).toBe(201);
    expect(res.data.notes.map((n) => n.code)).not.toContain('memory_missing');
    expect(res.data.notes.map((n) => n.code)).not.toContain('account_missing');
    expect(res.data.notes.map((n) => n.code)).not.toContain('policy_missing');
    const task = await prisma.task.findUniqueOrThrow({ where: { id: res.data.taskId } });
    expect(task.policyRef).toBe(policy.data.id);
    expect((task.parameters as { key: string; default?: unknown }[]).find((p) => p.key === 'landlord_phone')?.default).toEqual({ memory: { id: memory.id, attribute: 'phone' } });
    const email = await prisma.taskDelivery.findFirstOrThrow({ where: { taskId: res.data.taskId, kind: 'email' } });
    expect((email.config as { via: unknown }).via).toEqual({ connectionId: work.id });
  });

  it('refuses a newer format, a wrong field and an over-long goal, and writes nothing', async () => {
    const s = await login('refuse');
    const before = await prisma.task.count({ where: { userId: s.userId } });
    const base = { format: 'hexactra.task', formatVersion: 1, task: { name: 'A task', goal: 'Check the bill' } };
    const newer = await call(s, 'POST', '/api/tasks/import', { ...base, formatVersion: 2 });
    expect([newer.status, newer.code]).toEqual([400, 'TASK_FILE_VERSION']);
    const wrongFormat = await call(s, 'POST', '/api/tasks/import', { ...base, format: 'hexactra.agent-policies' });
    expect([wrongFormat.status, wrongFormat.code]).toEqual([400, 'TASK_FILE_INVALID']);
    const long = await call(s, 'POST', '/api/tasks/import', { ...base, task: { ...base.task, goal: 'x'.repeat(4001) } });
    expect([long.status, long.code, long.details?.path]).toEqual([400, 'TASK_FILE_INVALID', 'task.goal']);
    const unknown = await call(s, 'POST', '/api/tasks/import', { ...base, task: { ...base.task, hostId: '00000000-0000-4000-8000-000000000000' } });
    expect([unknown.status, unknown.code]).toEqual([400, 'TASK_FILE_INVALID']);
    expect(await prisma.task.count({ where: { userId: s.userId } })).toBe(before);
    // The smallest file is enough.
    const ok = await call<Imported>(s, 'POST', '/api/tasks/import', base);
    expect([ok.status, ok.data.name, ok.data.notes]).toEqual([201, 'A task', []]);
  });

  it('needs tasks:write', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/import', payload: { format: 'hexactra.task', formatVersion: 1, task: { name: 'x', goal: 'y' } } });
    expect(res.statusCode).toBe(401);
  });
});

describe('importedName', () => {
  it('adds " (imported)", then a number, and stays within 200 characters', () => {
    expect(importedName('Pay', new Set())).toBe('Pay');
    expect(importedName('Pay', new Set(['Pay']))).toBe('Pay (imported)');
    expect(importedName('Pay', new Set(['Pay', 'Pay (imported)']))).toBe('Pay (imported 2)');
    expect(importedName('x'.repeat(200), new Set(['x'.repeat(200)])).length).toBeLessThanOrEqual(200);
  });
});
