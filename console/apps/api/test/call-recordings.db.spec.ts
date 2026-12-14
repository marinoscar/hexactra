// E64.19 (#1522) against a real database: a call's audio. Stored only when the run records calls (storage is untouched otherwise), by
// the call's own upload handle, in parts and in order, joined into one WAV file when the call ends; played only to its owner by a
// short-lived link; in no export or delivery material; deleted with its run, by its owner and by the recordings retention job; and a
// recorder failure leaves the call and the run as they were.
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { userOwnedModelRegistry } from '@marinoscar/platform-api/core';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { CALL_RECORDING_PART_BYTES, callAudioKey, callPartKey } from '../src/recordings/call-recording-keys';
import { CALL_RECORDING_DELETED_AUDIT_ACTION, CallRecordingLinkController, RunCallRecordingController } from '../src/recordings/call-recordings.controller';
import { CALL_RECORDING_HANDLE_KIND, CallRecordingsService } from '../src/recordings/call-recordings.service';
import { RecordingsRetentionHandler } from '../src/recordings/recording-retention.jobs';
import { RunDeleteService } from '../src/tasks/run-delete.service';
import { RunFilesService } from '../src/tasks/run-files.service';
import { signToken } from '../src/tasks/signed-token';
import { CallsService } from '../src/voice/calls/calls.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
let calls: CallsService;
let service: CallRecordingsService;
const stamp = `${Date.now()}`;
const DAY = 86_400_000;
const objects = new Map<string, Buffer>();
const store = {
  put: async (k: string, b: Buffer) => void objects.set(k, Buffer.from(b)),
  get: async (k: string) => (objects.has(k) ? { bytes: objects.get(k)!, contentType: 'application/octet-stream' } : null),
  delete: async (k: string) => void objects.delete(k),
  // Streamed both ways, as the storage slice's store is; the map only stands in for the bucket.
  putStream: async (k: string, body: Readable) => {
    const got: Buffer[] = [];
    for await (const c of body) got.push(Buffer.from(c as Buffer));
    objects.set(k, Buffer.concat(got));
  },
  getStream: async (k: string) => (objects.has(k) ? Readable.from([objects.get(k)!]) : null),
};
const keysOf = (userId: string) => [...objects.keys()].filter((k) => k.startsWith(`call-recordings/${userId}/`));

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
  service = app.get(CallRecordingsService, { strict: false });
  // The test deployment's artifact store is replaced by an in-memory one everywhere call audio is read, written or deleted.
  for (const cls of [CallRecordingsService, RunCallRecordingController, CallRecordingLinkController, RecordingsRetentionHandler, RunDeleteService, RunFilesService]) {
    (app.get(cls as never, { strict: false }) as unknown as { store: typeof store }).store = store;
  }
});
afterAll(async () => {
  await app?.close();
});

type Session = { token: string; userId: string };
async function login(name: string, role: 'contributor' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `callrec-${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const as = (s: Session | null, method: 'GET' | 'DELETE', url: string, headers: Record<string, string> = {}) => app.inject({ method, url, headers: { ...(s ? { authorization: `Bearer ${s.token}` } : {}), ...headers } });

async function callOf(owner: Session, recordCalls: boolean, status: 'succeeded' | 'running' = 'succeeded') {
  const run = await prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: 'Call the store', trigger: 'api', status, recordCalls } });
  const call = await calls.start({ userId: owner.userId, runId: run.id, stepSeq: 1, to: '+15555550199', language: 'en', telephonyProvider: 'telnyx', voiceModelProvider: 'openai', engineProvider: 'livekit', voiceModel: 'voice-model-test' });
  return { runId: run.id, callId: call.id };
}

/** One part as the worker sends it: multipart, one file part, the handle as a bearer. */
function postPart(token: string | null, n: number, bytes: Buffer) {
  const boundary = `----call-audio-${randomUUID()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="part"; filename="part.pcm"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return app.inject({ method: 'POST', url: `/api/internal/voice-calls/v1/recording/parts/${n}`, headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...(token ? { authorization: `Bearer ${token}` } : {}) }, payload });
}
const complete = (token: string, note: string | null = null) =>
  app.inject({ method: 'POST', url: '/api/internal/voice-calls/v1/recording/complete', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: { note } });

const PART = (fill: number) => Buffer.alloc(CALL_RECORDING_PART_BYTES, fill);

/** A recorded call, uploaded and completed through the routes. */
async function recordedCall(owner: Session) {
  const { runId, callId } = await callOf(owner, true);
  const handle = (await service.handle(callId, 'http://api:3000', 30))!;
  expect((await postPart(handle.token, 0, PART(1))).statusCode).toBe(200);
  expect((await postPart(handle.token, 1, Buffer.alloc(3200, 2))).statusCode).toBe(200);
  expect((await complete(handle.token)).statusCode).toBe(200);
  return { runId, callId, handle };
}

describe('call audio (#1522)', () => {
  let owner: Session;
  let other: Session;
  let admin: Session;
  beforeAll(async () => {
    owner = await login('owner');
    other = await login('other');
    admin = await login('admin', 'admin');
  });
  afterEach(async () => {
    await app.inject({ method: 'PATCH', url: '/api/system-settings', headers: { authorization: `Bearer ${admin.token}` }, payload: { recordings: { keepDays: 30, maxMinutes: 60 } } });
  });

  it('with recordCalls off there is no handle, the routes refuse, and storage is untouched', async () => {
    const { callId } = await callOf(owner, false);
    const before = objects.size;
    expect(await service.handle(callId, 'http://api:3000', 30)).toBeNull();
    // Even a well-formed handle (made by hand) stores nothing for a call whose run does not record.
    const forged = signToken(CALL_RECORDING_HANDLE_KIND, { c: callId, u: owner.userId }, 600);
    expect((await postPart(forged, 0, PART(1))).statusCode).toBe(404);
    expect((await complete(forged, 'joined')).statusCode).toBe(200);
    expect(await prisma.runCallRecording.count({ where: { callId } })).toBe(0);
    expect(objects.size).toBe(before);
    expect(keysOf(owner.userId).filter((k) => k.includes(callId))).toEqual([]);
    expect(await prisma.runCall.findUniqueOrThrow({ where: { id: callId }, select: { recorded: true } })).toEqual({ recorded: false });
    expect(await service.handle(randomUUID(), 'http://api:3000', 30)).toBeNull();
  });

  it('with it on: parts in order by the handle, joined into one WAV file, the parts deleted', async () => {
    const { runId, callId } = await callOf(owner, true);
    const handle = (await service.handle(callId, 'http://api:3000/', 30))!;
    expect(handle.url).toBe('http://api:3000/api/internal/voice-calls/v1/recording');
    expect(await prisma.runCall.findUniqueOrThrow({ where: { id: callId }, select: { recorded: true } })).toEqual({ recorded: true });
    expect((await postPart(null, 0, PART(1))).statusCode).toBe(401);
    expect((await postPart(signToken('call-recording', { c: callId, u: owner.userId }, 600), 0, PART(1))).statusCode).toBe(401);
    expect((await postPart(handle.token, 1, PART(1))).statusCode).toBe(409);
    expect((await postPart(handle.token, 0, PART(1))).statusCode).toBe(200);
    // A retried part is acknowledged again and stored once.
    expect((await postPart(handle.token, 0, PART(1))).statusCode).toBe(200);
    expect((await postPart(handle.token, 1, Buffer.alloc(3200, 2))).statusCode).toBe(200);
    // After a short (last) part nothing more is taken.
    expect((await postPart(handle.token, 2, PART(3))).statusCode).toBe(409);
    expect(keysOf(owner.userId).filter((k) => k.includes(callId)).sort()).toEqual([callPartKey(owner.userId, callId, 0), callPartKey(owner.userId, callId, 1)]);
    expect((await complete(handle.token)).statusCode).toBe(200);
    const rec = await prisma.runCallRecording.findUniqueOrThrow({ where: { callId } });
    expect(rec).toMatchObject({ status: 'ready', mime: 'audio/wav', note: null, objectKey: callAudioKey(owner.userId, callId), userId: owner.userId });
    expect(Number(rec.bytes)).toBe(44 + CALL_RECORDING_PART_BYTES + 3200);
    expect(rec.durationMs).toBe(10_100);
    const wav = objects.get(callAudioKey(owner.userId, callId))!;
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(keysOf(owner.userId).filter((k) => k.includes(callId))).toEqual([callAudioKey(owner.userId, callId)]);
    // A repeated complete changes nothing; a part after it is refused.
    expect((await complete(handle.token)).statusCode).toBe(200);
    expect((await postPart(handle.token, 2, PART(1))).statusCode).toBe(409);
    expect(runId).toBeTruthy();
  });

  it('refuses a part past the administrator\'s longest recording, and keeps what it has', async () => {
    await app.inject({ method: 'PATCH', url: '/api/system-settings', headers: { authorization: `Bearer ${admin.token}` }, payload: { recordings: { maxMinutes: 1 } } });
    const { callId } = await callOf(owner, true);
    const handle = (await service.handle(callId, 'http://api:3000', 30))!;
    for (let n = 0; n < 6; n++) expect((await postPart(handle.token, n, PART(n))).statusCode).toBe(200);
    expect((await postPart(handle.token, 6, PART(6))).statusCode).toBe(413);
    expect((await complete(handle.token)).statusCode).toBe(200);
    expect(await prisma.runCallRecording.findUniqueOrThrow({ where: { callId } })).toMatchObject({ status: 'ready', note: 'max_length', durationMs: 60_000 });
  });

  it('a recorder failure leaves the call and the run as they were; the row says why', async () => {
    const { runId, callId } = await callOf(owner, true, 'running');
    const handle = (await service.handle(callId, 'http://api:3000', 30))!;
    const before = { run: await prisma.run.findUniqueOrThrow({ where: { id: runId }, select: { status: true, costUsd: true, error: true } }), call: await prisma.runCall.findUniqueOrThrow({ where: { id: callId }, select: { status: true, outcome: true } }) };
    expect((await complete(handle.token, 'announcement_failed')).statusCode).toBe(200);
    expect(await prisma.runCallRecording.findUniqueOrThrow({ where: { callId } })).toMatchObject({ status: 'failed', note: 'announcement_failed', objectKey: null });
    // An unknown note is not stored.
    const second = await callOf(owner, true);
    const h2 = (await service.handle(second.callId, 'http://api:3000', 30))!;
    expect((await complete(h2.token, 'the other party said something')).statusCode).toBe(200);
    expect(await prisma.runCallRecording.count({ where: { callId: second.callId } })).toBe(0);
    expect(await prisma.run.findUniqueOrThrow({ where: { id: runId }, select: { status: true, costUsd: true, error: true } })).toEqual(before.run);
    expect(await prisma.runCall.findUniqueOrThrow({ where: { id: callId }, select: { status: true, outcome: true } })).toEqual(before.call);
    expect(keysOf(owner.userId).filter((k) => k.includes(callId))).toEqual([]);
  });

  it('plays to its owner only, by a short-lived link with ranges; another user and no session get nothing', async () => {
    const { runId, callId } = await recordedCall(owner);
    const got = await as(owner, 'GET', `/api/runs/${runId}/calls/${callId}/recording`);
    expect(got.statusCode).toBe(200);
    const body = got.json<{ data: { url: string; status: string; masked: boolean; expiresAt: string } }>().data;
    expect(body).toMatchObject({ status: 'ready', masked: false, mime: 'audio/wav' });
    expect(body.url).toMatch(/^\/api\/call-recordings\//);
    expect(JSON.stringify(body)).not.toContain(`call-recordings/${owner.userId}`);
    expect(JSON.stringify(body)).not.toContain('audio.wav');
    const whole = await as(null, 'GET', body.url);
    expect(whole.statusCode).toBe(200);
    expect(whole.headers['content-type']).toMatch(/^audio\/wav/);
    expect(whole.headers['cache-control']).toBe('private, no-store');
    const part = await as(null, 'GET', body.url, { range: 'bytes=0-3' });
    expect(part.statusCode).toBe(206);
    expect(part.rawPayload.toString('ascii')).toBe('RIFF');
    expect((await as(null, 'GET', `${body.url}x`)).statusCode).toBe(404);
    // A run recording's link, or an upload handle, never plays call audio.
    const rec = await prisma.runCallRecording.findUniqueOrThrow({ where: { callId } });
    expect((await as(null, 'GET', `/api/call-recordings/${signToken('run-recording', { r: rec.id, u: owner.userId }, 600)}`)).statusCode).toBe(404);
    expect((await as(null, 'GET', `/api/call-recordings/${signToken(CALL_RECORDING_HANDLE_KIND, { r: rec.id, u: owner.userId }, 600)}`)).statusCode).toBe(404);
    expect((await as(other, 'GET', `/api/runs/${runId}/calls/${callId}/recording`)).statusCode).toBe(404);
    expect((await as(admin, 'GET', `/api/runs/${runId}/calls/${callId}/recording`)).statusCode).toBe(404);
    expect((await as(null, 'GET', `/api/runs/${runId}/calls/${callId}/recording`)).statusCode).toBe(401);
    // The call list says it was recorded, and nothing more.
    const list = await as(owner, 'GET', `/api/runs/${runId}/calls`);
    expect(list.json<{ data: { items: { recorded: boolean }[] } }>().data.items[0]!.recorded).toBe(true);
    expect(list.body).not.toMatch(/call-recordings|audio\.wav/);
  });

  it('is in no export and no delivery material, and never in the user data export', async () => {
    const { runId } = await recordedCall(owner);
    const NEVER = /call-recordings|audio\.wav|RIFF|recording-upload|internal\/voice-calls/;
    const exported = await as(owner, 'GET', `/api/runs/${runId}/export?format=json&screenshots=embed`);
    expect(exported.statusCode).toBe(200);
    expect(exported.body).not.toMatch(NEVER);
    const files = app.get(RunFilesService, { strict: false });
    const json = await files.json(owner.userId, runId, { screenshots: 'embed' });
    expect(json.bytes.toString('utf8')).not.toMatch(NEVER);
    const pdf = await files.pdf(owner.userId, runId, { screenshots: 'embed' });
    expect(pdf.bytes.toString('latin1')).not.toMatch(/call-recordings|audio\.wav|\/api\/call-recordings\//);
    expect(userOwnedModelRegistry.get('RunCallRecording')).toMatchObject({ ownerField: 'userId', purge: 'delete', export: 'exclude' });
  });

  it('is deleted by its owner (audited), and with its run', async () => {
    const a = await recordedCall(owner);
    expect((await as(other, 'DELETE', `/api/runs/${a.runId}/calls/${a.callId}/recording`)).statusCode).toBe(404);
    expect((await as(owner, 'DELETE', `/api/runs/${a.runId}/calls/${a.callId}/recording`)).statusCode).toBe(204);
    expect(objects.has(callAudioKey(owner.userId, a.callId))).toBe(false);
    expect(await prisma.auditEvent.count({ where: { action: CALL_RECORDING_DELETED_AUDIT_ACTION, targetId: a.runId, actorUserId: owner.userId } })).toBe(1);
    expect(await prisma.runCall.count({ where: { id: a.callId } })).toBe(1);

    const b = await recordedCall(owner);
    // One more call of the same run still recording: its parts go too.
    const c = await calls.start({ userId: owner.userId, runId: b.runId, stepSeq: 2, to: '+15555550198', language: 'en', telephonyProvider: 'telnyx', voiceModelProvider: 'openai', engineProvider: 'livekit', voiceModel: 'voice-model-test' });
    const hc = (await service.handle(c.id, 'http://api:3000', 30))!;
    expect((await postPart(hc.token, 0, PART(4))).statusCode).toBe(200);
    expect(objects.has(callPartKey(owner.userId, c.id, 0))).toBe(true);
    await app.get(RunDeleteService, { strict: false }).deleteOne(owner.userId, b.runId);
    expect(objects.has(callAudioKey(owner.userId, b.callId))).toBe(false);
    expect(objects.has(callPartKey(owner.userId, c.id, 0))).toBe(false);
    expect(await prisma.runCallRecording.count({ where: { callId: { in: [b.callId, c.id] } } })).toBe(0);
  });

  it('the retention job deletes call audio at the configured age, keeps a younger one, and finishes one the worker left', async () => {
    const old = await recordedCall(owner);
    const young = await recordedCall(owner);
    await prisma.runCallRecording.update({ where: { callId: old.callId }, data: { createdAt: new Date(Date.now() - 31 * DAY) } });
    await prisma.runCallRecording.update({ where: { callId: young.callId }, data: { createdAt: new Date(Date.now() - 29 * DAY) } });
    // A recording whose worker went away: parts stored, never completed, its call ended long ago.
    const left = await callOf(owner, true);
    const hl = (await service.handle(left.callId, 'http://api:3000', 30))!;
    expect((await postPart(hl.token, 0, PART(5))).statusCode).toBe(200);
    await prisma.runCall.update({ where: { id: left.callId }, data: { endedAt: new Date(Date.now() - DAY), status: 'ended', outcome: 'completed' } });
    await prisma.$executeRaw`UPDATE run_call_recordings SET updated_at = now() - interval '2 hours' WHERE call_id = ${left.callId}::uuid`;

    const handler = app.get(RecordingsRetentionHandler, { strict: false });
    const totals = await handler.purge(`job-callrec-${stamp}`);
    expect(totals.callAudioDeleted).toBeGreaterThanOrEqual(1);
    expect(totals.callAudioFinished).toBeGreaterThanOrEqual(1);
    expect(await prisma.runCallRecording.count({ where: { callId: old.callId } })).toBe(0);
    expect(objects.has(callAudioKey(owner.userId, old.callId))).toBe(false);
    expect(await prisma.runCallRecording.count({ where: { callId: young.callId } })).toBe(1);
    expect(objects.has(callAudioKey(owner.userId, young.callId))).toBe(true);
    expect(await prisma.runCallRecording.findUniqueOrThrow({ where: { callId: left.callId } })).toMatchObject({ status: 'ready', note: 'worker_lost' });

    // Kept indefinitely: nothing is deleted.
    await app.inject({ method: 'PATCH', url: '/api/system-settings', headers: { authorization: `Bearer ${admin.token}` }, payload: { recordings: { keepDays: null } } });
    await prisma.runCallRecording.update({ where: { callId: young.callId }, data: { createdAt: new Date(Date.now() - 400 * DAY) } });
    expect((await handler.purge(`job-callrec-b-${stamp}`)).callAudioDeleted).toBe(0);
    expect(await prisma.runCallRecording.count({ where: { callId: young.callId } })).toBe(1);
  });
});
