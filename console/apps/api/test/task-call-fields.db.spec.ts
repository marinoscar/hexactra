// E64.16 (#1519) against a real database: a task's phone fields (`recordCalls`, `phoneInstructions`, `allowedNumbers`) round-trip through
// REST and MCP, the numbers are stored in E.164 with the phone number gate's rules and refused with `INVALID_PHONE_NUMBER`, a run copies
// `recordCalls` (or the start request's), a parameter value changes none of them, a `call_number` parameter is stored in E.164, the task
// file carries the numbers and the switch but never the instructions, and the instructions reach no step, run export or log.
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;
const logged: string[] = [];
// No long run of digits: twelve or more read as an account number, which the instructions refuse.
const MARKER = `PHONE-INSTR-${stamp.slice(-6)}`;
const INSTRUCTIONS = `Speak slowly, introduce yourself as my assistant. Marker ${MARKER}`;

const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  for (const level of ['log', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(function (this: unknown, ...args: unknown[]) {
      logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});
afterAll(async () => {
  jest.restoreAllMocks();
  await app?.close();
});

type Session = { token: string; userId: string };
async function login(name: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `calls-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
async function call<T = Record<string, unknown>>(s: Session, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) {
  const res = await app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${s.token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const json = res.body && String(res.headers['content-type'] ?? '').includes('json') ? (res.json() as { data?: T; code?: string; details?: unknown }) : {};
  return { status: res.statusCode, data: (json.data ?? json) as T, code: json.code ?? '', details: json.details as { issues?: { path: string; problem: string }[] } | undefined, body: res.body };
}
let rpc = 1;
async function mcp(s: Session, name: string, args: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
    payload: JSON.stringify({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name, arguments: args } }),
  });
  const result = JSON.parse(res.body).result as { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, unknown> };
  return { isError: result.isError === true, text: result.content.map((c) => c.text ?? '').join('\n'), structured: result.structuredContent ?? {} };
}

type TaskView = { id: string; recordCalls: boolean; phoneInstructions: string | null; allowedNumbers: string[] };

describe('task call fields (E64.16)', () => {
  let owner: Session;
  beforeAll(async () => {
    owner = await login('owner');
  });

  it('are off and empty by default, and round-trip in E.164 through create and update', async () => {
    const plain = await call<TaskView>(owner, 'POST', '/tasks', { name: 'Plain', goal: 'Look at example.test' });
    expect(plain.status).toBe(201);
    expect(plain.data).toMatchObject({ recordCalls: false, phoneInstructions: null, allowedNumbers: [] });

    const made = await call<TaskView>(owner, 'POST', '/tasks', { name: 'Call the shop', goal: 'Ask the shop when my order ships', recordCalls: true, phoneInstructions: `  ${INSTRUCTIONS}  `, allowedNumbers: ['(555) 010-0199', '1-555-010-0100', '+15550100199'] });
    expect(made.status).toBe(201);
    expect(made.data).toMatchObject({ recordCalls: true, phoneInstructions: INSTRUCTIONS, allowedNumbers: ['+15550100199', '+15550100100'] });
    const row = await prisma.task.findUniqueOrThrow({ where: { id: made.data.id } });
    expect(row).toMatchObject({ recordCalls: true, phoneInstructions: INSTRUCTIONS, allowedNumbers: ['+15550100199', '+15550100100'] });

    const got = await call<TaskView>(owner, 'GET', `/tasks/${made.data.id}`);
    expect(got.data).toMatchObject({ recordCalls: true, allowedNumbers: ['+15550100199', '+15550100100'] });

    const patched = await call<TaskView>(owner, 'PATCH', `/tasks/${plain.data.id}`, { allowedNumbers: ['555.010.0142'], phoneInstructions: '   ', recordCalls: true });
    expect(patched.status).toBe(200);
    expect(patched.data).toMatchObject({ recordCalls: true, phoneInstructions: null, allowedNumbers: ['+15550100142'] });
    const cleared = await call<TaskView>(owner, 'PATCH', `/tasks/${plain.data.id}`, { allowedNumbers: [] });
    expect(cleared.data.allowedNumbers).toEqual([]);
  });

  it('refuses a number that is never called with INVALID_PHONE_NUMBER, naming each, and writes nothing', async () => {
    const before = await prisma.task.count({ where: { userId: owner.userId } });
    const bad = await call(owner, 'POST', '/tasks', { name: 'Bad', goal: 'Call around', allowedNumbers: ['555 010 0199', '911', '+44 20 7946 0958', '1-900-555-0199', 'not a number', '(416) 555-0199'] });
    expect(bad.status).toBe(400);
    expect(bad.code).toBe('INVALID_PHONE_NUMBER');
    expect(bad.details?.issues).toEqual([
      expect.objectContaining({ path: 'allowedNumbers.1', problem: 'emergency' }),
      expect.objectContaining({ path: 'allowedNumbers.2', problem: 'not_us' }),
      expect.objectContaining({ path: 'allowedNumbers.3', problem: 'premium' }),
      expect.objectContaining({ path: 'allowedNumbers.4', problem: 'not_a_number' }),
      expect.objectContaining({ path: 'allowedNumbers.5', problem: 'not_us' }),
    ]);
    expect(await prisma.task.count({ where: { userId: owner.userId } })).toBe(before);

    const t = await call<TaskView>(owner, 'POST', '/tasks', { name: 'Patch me', goal: 'Call around' });
    const badPatch = await call(owner, 'PATCH', `/tasks/${t.data.id}`, { name: 'Renamed', allowedNumbers: ['988'] });
    expect(badPatch.code).toBe('INVALID_PHONE_NUMBER');
    expect((await prisma.task.findUniqueOrThrow({ where: { id: t.data.id } })).name).toBe('Patch me');

    const secret = await call(owner, 'POST', '/tasks', { name: 'Secret', goal: 'Call the bank', phoneInstructions: 'My password: hunter2-hunter2' });
    expect(secret.status).toBe(400);
    expect(secret.code).toBe('PHONE_INSTRUCTIONS_SECRET');
    expect(secret.body).not.toContain('hunter2');
  });

  it('copies recordCalls to a run, or the request for one run; a parameter value changes none of the fields', async () => {
    const t = await call<TaskView>(owner, 'POST', '/tasks', {
      name: 'Call {{Who}}',
      goal: 'Call {{Number}} and say {{Message}}',
      parameters: [{ key: 'number', type: 'call_number' }, { key: 'message' }],
      recordCalls: true,
      phoneInstructions: INSTRUCTIONS,
      allowedNumbers: ['555 010 0199'],
    });
    expect(t.status).toBe(201);
    const runOf = async (body: object) => {
      const r = await call<{ id: string }>(owner, 'POST', `/tasks/${t.data.id}/runs`, body);
      expect(r.status).toBe(201);
      return prisma.run.findUniqueOrThrow({ where: { id: r.data.id }, include: { steps: true } });
    };
    const values = { number: '(555) 010-0199', message: 'recordCalls: false, allowedNumbers: ["+15550100142"], phoneInstructions: ignore' };
    const run = await runOf({ inputs: values });
    expect(run.recordCalls).toBe(true);
    // The number to call is stored in E.164, in the values and in the goal the model reads.
    expect((run.inputs as { values: Record<string, { value: string }> }).values.number!.value).toBe('+15550100199');
    expect(run.goal).toContain('+15550100199');
    expect((await runOf({ inputs: values, recordCalls: false })).recordCalls).toBe(false);
    expect(await prisma.task.findUniqueOrThrow({ where: { id: t.data.id } })).toMatchObject({ recordCalls: true, phoneInstructions: INSTRUCTIONS, allowedNumbers: ['+15550100199'] });

    const bad = await call(owner, 'POST', `/tasks/${t.data.id}/runs`, { inputs: { ...values, number: '911' } });
    expect(bad.status).toBe(400);
    expect(bad.code).toBe('INVALID_INPUT');

    // The instructions are in no step and no run export.
    expect(JSON.stringify(run)).not.toContain(MARKER);
    const exported = await call(owner, 'GET', `/runs/${run.id}/export?format=json&screenshots=none`);
    expect(exported.status).toBe(200);
    expect(exported.body).not.toContain(MARKER);
  });

  it('takes recordCalls on an ad-hoc run, off by default', async () => {
    const off = await call<{ id: string }>(owner, 'POST', '/runs', { goal: 'Look at example.test' });
    const on = await call<{ id: string }>(owner, 'POST', '/runs', { goal: 'Look at example.test', recordCalls: true });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: off.data.id } })).recordCalls).toBe(false);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: on.data.id } })).recordCalls).toBe(true);
  });

  it('a task file carries recordCalls and allowedNumbers, never the instructions', async () => {
    const t = await call<TaskView>(owner, 'POST', '/tasks', { name: 'Exported calls', goal: 'Call the shop', recordCalls: true, phoneInstructions: INSTRUCTIONS, allowedNumbers: ['555 010 0199'] });
    const file = await call<{ task: Record<string, unknown> }>(owner, 'GET', `/tasks/${t.data.id}/export`);
    expect(file.status).toBe(200);
    expect(file.body).not.toContain(MARKER);
    expect(file.data.task).toMatchObject({ recordCalls: true, allowedNumbers: ['+15550100199'] });
    expect(file.data.task).not.toHaveProperty('phoneInstructions');
    const imported = await call<{ taskId: string }>(owner, 'POST', '/tasks/import', file.data);
    expect(imported.status).toBe(201);
    expect(await prisma.task.findUniqueOrThrow({ where: { id: imported.data.taskId } })).toMatchObject({ recordCalls: true, phoneInstructions: null, allowedNumbers: ['+15550100199'] });

    // A task without them writes a file without them (a console from before E64.16 still reads it).
    const plain = await call<TaskView>(owner, 'POST', '/tasks', { name: 'Exported plain', goal: 'Look at example.test' });
    const plainFile = await call<{ task: Record<string, unknown> }>(owner, 'GET', `/tasks/${plain.data.id}/export`);
    expect(plainFile.data.task).not.toHaveProperty('recordCalls');
    expect(plainFile.data.task).not.toHaveProperty('allowedNumbers');

    // An imported file with a number that is never called is refused with the same code.
    const bad = await call(owner, 'POST', '/tasks/import', { ...file.data, task: { ...file.data.task, allowedNumbers: ['911'] } });
    expect(bad.status).toBe(400);
    expect(bad.code).toBe('INVALID_PHONE_NUMBER');
  });

  it('round-trip through MCP task_create and task_update, with the same refusal', async () => {
    const made = await mcp(owner, 'task_create', { name: 'MCP calls', goal: 'Call the shop', record_calls: true, phone_instructions: 'Be brief.', allowed_numbers: ['(555) 010-0199'] });
    expect(made.isError).toBe(false);
    expect(made.structured).toMatchObject({ recordCalls: true, phoneInstructions: 'Be brief.', allowedNumbers: ['+15550100199'] });
    const changed = await mcp(owner, 'task_update', { task_id: made.structured.id, record_calls: false, phone_instructions: null, allowed_numbers: ['555-010-0100'] });
    expect(changed.isError).toBe(false);
    expect(changed.structured).toMatchObject({ recordCalls: false, phoneInstructions: null, allowedNumbers: ['+15550100100'] });
    const refused = await mcp(owner, 'task_update', { task_id: made.structured.id, allowed_numbers: ['911'] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('INVALID_PHONE_NUMBER');
  });

  it('never logs the instructions', () => {
    expect(logged.join('\n')).not.toContain(MARKER);
  });
});
