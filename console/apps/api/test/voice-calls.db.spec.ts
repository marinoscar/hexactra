// E64.6 (#1509) against a real database: a run's calls. Turns are masked before the write (nothing reads the raw text back), no column
// holds the full number, a call's cost is added to the run (and so to the usage report's runs total) in one transaction, the read routes
// are owner-only (404 for anybody else), and deleting a run deletes its calls, turns and recording rows.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { callNumberHash } from '../src/voice/calls/call-number';
import { CallsService } from '../src/voice/calls/calls.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
let calls: CallsService;
const stamp = `${Date.now()}`;
const NUMBER = '+15555550199';

const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  calls = app.get(CallsService);
});
afterAll(async () => {
  await app?.close();
});

type Session = { token: string; userId: string };
async function login(name: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `calls-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const get = (s: Session, url: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${s.token}` } });

async function runOf(owner: Session, costUsd = 0) {
  return prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: 'Call the store', trigger: 'api', status: 'running', costUsd } });
}
async function startCall(owner: Session, runId: string) {
  return calls.start({ userId: owner.userId, runId, stepSeq: 3, to: NUMBER, language: 'en', telephonyProvider: 'telnyx', voiceModelProvider: 'openai', engineProvider: 'livekit', voiceModel: 'voice-model-test' });
}

describe('run calls (#1509)', () => {
  let owner: Session;
  let other: Session;
  beforeAll(async () => {
    owner = await login('owner');
    other = await login('other');
  });

  it('stores only the masked number and its HMAC: no column holds the full number', async () => {
    const run = await runOf(owner);
    const started = await startCall(owner, run.id);
    expect(started.toMasked).toBe('(•••) •••-0199');
    expect(started.toHash).toBe(callNumberHash(NUMBER));
    const [row] = await prisma.$queryRawUnsafe<Record<string, unknown>[]>('SELECT * FROM run_calls WHERE id = $1::uuid', started.id);
    const all = JSON.stringify(row);
    expect(all).not.toContain('5555550199');
    expect(all).not.toContain('555555');
    await expect(calls.start({ userId: other.userId, runId: run.id, stepSeq: 1, to: NUMBER, language: 'en', telephonyProvider: 't', voiceModelProvider: 'v', engineProvider: 'e', voiceModel: 'm' })).rejects.toThrow();
    await expect(calls.start({ userId: owner.userId, runId: run.id, stepSeq: 1, to: '555-0199', language: 'en', telephonyProvider: 't', voiceModelProvider: 'v', engineProvider: 'e', voiceModel: 'm' })).rejects.toThrow(RangeError);
  });

  it('masks a turn before the write: the card, the one-time code and the email are never in the database', async () => {
    const run = await runOf(owner);
    const { id } = await startCall(owner, run.id);
    const raw = 'The card is 4242 4242 4242 4242, the code is 482913, write to owner.person@example.com';
    const turn = await calls.appendTurn(id, { speaker: 'other', text: raw });
    expect(turn).toMatchObject({ seq: 1, speaker: 'other', masked: 3 });
    await calls.appendTurn(id, { speaker: 'agent', text: 'Thank you.' });
    const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>('SELECT * FROM run_call_turns WHERE call_id = $1::uuid ORDER BY seq', id);
    expect(rows.map((r) => r.seq)).toEqual([1, 2]);
    const dump = JSON.stringify(rows);
    for (const secret of ['4242 4242 4242 4242', '4242424242424242', '482913', 'owner.person@example.com']) expect(dump).not.toContain(secret);
    // A replayed event with the same seq is not written twice.
    expect(await calls.appendTurn(id, { speaker: 'agent', text: 'again', seq: 2 })).toMatchObject({ seq: 2, text: 'Thank you.' });
    // The route reads the masked text back, and nothing else exists to read.
    const page = await get(owner, `/api/runs/${run.id}/calls/${id}/turns`);
    expect(page.statusCode).toBe(200);
    const body = page.json<{ data: { items: { text: string; masked: number }[]; hasMore: boolean } }>().data;
    expect(body.items).toHaveLength(2);
    expect(body.items[0]!.text).toContain('code is ••••••');
    expect(JSON.stringify(body)).not.toContain('482913');
    const after = (await get(owner, `/api/runs/${run.id}/calls/${id}/turns?after=1&limit=1`)).json<{ data: { items: { seq: number }[]; hasMore: boolean } }>().data;
    expect(after).toEqual({ items: [expect.objectContaining({ seq: 2 })], hasMore: false });
    expect((await get(owner, `/api/runs/${run.id}/calls/${id}/turns?after=-1`)).statusCode).toBe(400);
  });

  it('keeps no person turn after the owner joined, only a system one', async () => {
    const run = await runOf(owner);
    const { id } = await startCall(owner, run.id);
    await calls.setStatus(id, 'transferring', { joinedByOwner: true });
    expect(await calls.appendTurn(id, { speaker: 'owner', text: 'Hi, it is me' })).toBeNull();
    expect(await calls.appendTurn(id, { speaker: 'system', text: 'The owner joined the call.' })).toMatchObject({ seq: 1, speaker: 'system' });
    expect(await prisma.runCallTurn.count({ where: { callId: id } })).toBe(1);
  });

  it("adds the call's cost to the run in the same transaction, and to the usage report's runs total", async () => {
    const run = await runOf(owner, 0.25);
    const before = (await get(owner, '/api/usage/report?range=7d')).json<{ data: { runs: { costUsd: number } } }>().data.runs.costUsd;
    const { id } = await startCall(owner, run.id);
    await calls.setStatus(id, 'ringing');
    await calls.setStatus(id, 'talking');
    await calls.addCost(id, { usd: 0.1 });
    await calls.addCost(id, { usd: 0.05 });
    let r = await prisma.run.findUniqueOrThrow({ where: { id: run.id } });
    expect(Number(r.costUsd)).toBeCloseTo(0.4, 6);
    expect(r.costKnown).toBe(true);
    // The total at the end adds only what the deltas did not (0.42 - 0.15), once, however often end is called.
    const ended = await calls.end(id, { outcome: 'completed', totalCostUsd: 0.42, summary: 'Booked; confirmation sent to owner.person@example.com', reported: { confirmation: 'code 778812' }, holdSeconds: 30 });
    await calls.end(id, { outcome: 'failed', totalCostUsd: 9 });
    r = await prisma.run.findUniqueOrThrow({ where: { id: run.id } });
    expect(Number(r.costUsd)).toBeCloseTo(0.67, 6);
    expect(ended).toMatchObject({ status: 'ended', outcome: 'completed', costUsd: 0.42, costKnown: true, holdSeconds: 30 });
    expect(ended.answeredAt).not.toBeNull();
    expect(ended.summary).not.toContain('owner.person@example.com');
    expect(ended.reported.confirmation).toBe('code ••••••');
    const after = (await get(owner, '/api/usage/report?range=7d')).json<{ data: { runs: { costUsd: number } } }>().data.runs.costUsd;
    // `before` already counted the run's own 0.25: the report grew by exactly the call's 0.42.
    expect(after - before).toBeCloseTo(0.42, 6);
    // An unpriced part makes both figures lower bounds.
    const run2 = await runOf(owner);
    const c2 = await startCall(owner, run2.id);
    await calls.addCost(c2.id, { usd: 0.01, known: false });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: run2.id } })).costKnown).toBe(false);
    expect((await prisma.runCall.findUniqueOrThrow({ where: { id: c2.id } })).costKnown).toBe(false);
    await expect(calls.addCost(c2.id, { usd: -1 })).rejects.toThrow(RangeError);
  });

  it('lists the calls to the owner only; anybody else gets 404 on both routes', async () => {
    const run = await runOf(owner);
    const { id } = await startCall(owner, run.id);
    await calls.appendTurn(id, { speaker: 'agent', text: 'Hello' });
    const list = await get(owner, `/api/runs/${run.id}/calls`);
    expect(list.statusCode).toBe(200);
    const items = list.json<{ data: { items: Record<string, unknown>[] } }>().data.items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id, toMasked: '(•••) •••-0199', status: 'dialing', outcome: null, turnCount: 1, stepSeq: 3 });
    expect(items[0]).not.toHaveProperty('toHash');
    const otherList = await get(other, `/api/runs/${run.id}/calls`);
    expect(otherList.statusCode).toBe(404);
    expect(otherList.json<{ code?: string }>().code ?? otherList.body).toContain('RUN_NOT_FOUND');
    expect((await get(other, `/api/runs/${run.id}/calls/${id}/turns`)).statusCode).toBe(404);
    // A call of another run, under the owner's own run, is 404 too.
    const run2 = await runOf(owner);
    const wrong = await get(owner, `/api/runs/${run2.id}/calls/${id}/turns`);
    expect(wrong.statusCode).toBe(404);
    expect(wrong.body).toContain('CALL_NOT_FOUND');
    expect((await app.inject({ method: 'GET', url: `/api/runs/${run.id}/calls` })).statusCode).toBe(401);
  });

  it('deletes the calls, turns and recording rows with the run', async () => {
    const run = await runOf(owner);
    const { id } = await startCall(owner, run.id);
    await calls.appendTurn(id, { speaker: 'agent', text: 'Hello' });
    await prisma.runCallRecording.create({ data: { callId: id, userId: owner.userId, status: 'ready', objectKey: `call-recordings/${owner.userId}/${id}`, bytes: 10, durationMs: 1000 } });
    await prisma.forUser({ userId: owner.userId }).run.delete({ where: { id: run.id } });
    expect(await prisma.runCall.count({ where: { id } })).toBe(0);
    expect(await prisma.runCallTurn.count({ where: { callId: id } })).toBe(0);
    expect(await prisma.runCallRecording.count({ where: { callId: id } })).toBe(0);
  });
});
