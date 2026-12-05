// `GET /runs/:id/live` (#1300): the run's browser as a live stream. The owner only, live runs only, the frames as the fabric sent
// them, a fallback message for a node without a live stream, it stops when the page closes, and nothing is stored.
import { EventEmitter } from 'node:events';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { ConflictException } from '@nestjs/common';

import type { FabricClient } from '../src/fabric/fabric.client';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { RunLiveController } from '../src/runner/run-live.controller';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;
const SESSION = '00000000-0000-4000-8000-00000000130a';

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function login(name: string): Promise<{ id: string; token: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `live-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { id: me.json<{ data: { id: string } }>().data.id, token };
}

/** A fabric that answers live_frame with numbered frames, or as an older node does. */
function fabric(opts: { old?: boolean } = {}) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let seq = 0;
  const client = {
    request: async (method: string, path: string, o: { body?: unknown } = {}) => {
      calls.push({ method, path, body: o.body });
      await new Promise((r) => setTimeout(r, 5));
      if (opts.old) return { id: 'op', state: 'failed', error: "unsupported: this node's agent is older than the live_frame action; update the node (hexactra agent update)" };
      seq += 1;
      return { id: 'op', state: 'succeeded', result: { seq, mime: 'image/jpeg', data: Buffer.from(`jpeg-${seq}`).toString('base64'), width: 1280, height: 720, captured_at: Date.now() } };
    },
    raw: async () => {
      throw new Error('a live frame is never fetched as an artifact');
    },
  } as unknown as FabricClient;
  return { client, calls };
}

/** A hijackable reply whose raw response collects what was written. */
function reply() {
  const raw = Object.assign(new EventEmitter(), {
    chunks: [] as Buffer[],
    status: 0,
    headers: {} as Record<string, string>,
    ended: false,
    destroyed: false,
    writeHead(status: number, headers: Record<string, string>) {
      raw.status = status;
      raw.headers = headers;
    },
    write(b: Buffer) {
      raw.chunks.push(b);
      return true;
    },
    end() {
      raw.ended = true;
    },
  });
  return { r: { hijack: () => undefined, raw } as never, raw };
}

/** The stream's messages: a 4-byte header length, the JSON header, then `size` bytes. */
function messages(chunks: Buffer[]) {
  const all = Buffer.concat(chunks);
  const out: Array<{ head: Record<string, unknown>; body: Buffer }> = [];
  let at = 0;
  while (at + 4 <= all.length) {
    const n = all.readUInt32BE(at);
    const head = JSON.parse(all.subarray(at + 4, at + 4 + n).toString()) as Record<string, unknown>;
    const size = Number(head.size ?? 0);
    out.push({ head, body: all.subarray(at + 4 + n, at + 4 + n + size) });
    at += 4 + n + size;
  }
  return out;
}

const until = async (what: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('GET /runs/:id/live', () => {
  it('streams the frames while the page reads, at most 10 a second, stops when it closes, and stores nothing', async () => {
    const { id: userId } = await login('owner');
    const run = await prisma.run.create({ data: { userId, goal: 'Watch me', status: 'running', sessionId: SESSION } });
    const f = fabric();
    const controller = new RunLiveController(prisma, f.client);
    const out = reply();
    await controller.liveStream(userId, run.id, out.r);
    let firstAt = 0;
    try {
      await until(() => {
        if (!firstAt && messages(out.raw.chunks).some((m) => m.head.type === 'frame')) firstAt = Date.now();
        return messages(out.raw.chunks).filter((m) => m.head.type === 'frame').length >= 8;
      });
    } catch (e) {
      out.raw.emit('close');
      throw e;
    }
    const tenth = Date.now();
    const frames = messages(out.raw.chunks).filter((m) => m.head.type === 'frame');
    expect(out.raw.status).toBe(200);
    expect(out.raw.headers['cache-control']).toBe('no-store');
    expect(frames[0]!.head).toMatchObject({ type: 'frame', seq: 1, width: 1280, height: 720 });
    expect(frames[0]!.body.toString()).toBe('jpeg-1');
    expect((f.calls[0]!.body as { action: unknown }).action).toEqual({ type: 'live_frame', after: 0, wait_ms: 800, max_width: 1920, quality: 85 });
    // At most 10 a second: seven gaps between eight frames take at least 0.65 s.
    expect(tenth - firstAt).toBeGreaterThanOrEqual(650);

    // The page closes: the feed stops asking.
    out.raw.emit('close');
    expect(out.raw.ended).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    const asked = f.calls.length;
    await new Promise((r) => setTimeout(r, 500));
    expect(f.calls.length).toBe(asked);
    expect(controller.live.active).toBe(0);

    // Nothing was stored: no step, no recording, no artifact fetched.
    expect(await prisma.runStep.count({ where: { runId: run.id } })).toBe(0);
    expect(await prisma.runRecording.count({ where: { runId: run.id } })).toBe(0);
    expect(f.calls.every((c) => c.method === 'POST')).toBe(true);
  });

  it('tells the page to use the screenshot when the node has no live stream', async () => {
    const { id: userId } = await login('old-node');
    const run = await prisma.run.create({ data: { userId, goal: 'Old node', status: 'running', sessionId: SESSION.replace('130a', '130b') } });
    const out = reply();
    await new RunLiveController(prisma, fabric({ old: true }).client).liveStream(userId, run.id, out.r);
    await until(() => out.raw.ended);
    expect(messages(out.raw.chunks).map((m) => m.head)).toEqual([{ type: 'fallback', reason: 'node_outdated' }]);
  });

  it('has no stream for a run that ended or never got a browser', async () => {
    const { id: userId } = await login('ended');
    const ended = await prisma.run.create({ data: { userId, goal: 'Done', status: 'succeeded', sessionId: SESSION } });
    const fresh = await prisma.run.create({ data: { userId, goal: 'Queued' } });
    for (const run of [ended, fresh]) {
      const f = fabric();
      const failed = await new RunLiveController(prisma, f.client).liveStream(userId, run.id, reply().r).catch((e: unknown) => e);
      expect((failed as ConflictException).getResponse()).toMatchObject({ code: 'RUN_NOT_LIVE' });
      expect(f.calls).toHaveLength(0);
    }
  });

  it("is the owner's only: another person gets 404, and no one signed out gets anything", async () => {
    const owner = await login('mine');
    const other = await login('other');
    const run = await prisma.run.create({ data: { userId: owner.id, goal: 'Private', status: 'running', sessionId: SESSION } });
    const theirs = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/live`, headers: { authorization: `Bearer ${other.token}` } });
    expect(theirs.statusCode).toBe(404);
    const anonymous = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/live` });
    expect(anonymous.statusCode).toBe(401);
  });
});

// The run page live (#1355): the `run` events of GET /runs/:id/stream carry the plan (when it changes) and where the time went.
describe('the run stream carries the plan and the timing (#1355)', () => {
  const planOf = (done: number) => ({
    version: done + 1,
    items: [
      { id: 'p1', text: 'Read the profile', status: done >= 1 ? 'done' : 'doing', startSeq: 1, endSeq: done >= 1 ? 1 : null },
      { id: 'p2', text: 'Write the document', status: done >= 1 ? 'doing' : 'pending', startSeq: done >= 1 ? 2 : null, endSeq: null },
    ],
  });

  it('sends the plan and the timing at once, then a plan change as soon as the step that made it is saved', async () => {
    const { id: userId } = await login('plan');
    const run = await prisma.run.create({ data: { userId, goal: 'Plan me', status: 'running', startedAt: new Date(Date.now() - 65_000), transcript: { plan: planOf(0), secret: 'never sent' } as never } });
    const controller = app.get(RunLiveController);
    const runs: Array<Record<string, unknown>> = [];
    const sub = controller.stream(userId, run.id).subscribe((e) => {
      if (e.type === 'run') runs.push(e.data as Record<string, unknown>);
    });
    try {
      await waitUntil(() => runs.length >= 1);
      const first = runs[0]!;
      expect((first.plan as { done: number; total: number }).total).toBe(2);
      expect((first.plan as { done: number }).done).toBe(0);
      expect(JSON.stringify(first)).not.toContain('never sent');
      const timing = first.timing as { totalMs: number; parts: object };
      expect(timing.totalMs).toBeGreaterThanOrEqual(65_000);
      expect(timing.parts).toBeDefined();

      // The harness saves the plan with the step that changed it.
      await prisma.$transaction([
        prisma.run.update({ where: { id: run.id }, data: { transcript: { plan: planOf(1) } as never, stepCount: 1 } }),
        prisma.runStep.create({ data: { runId: run.id, seq: 1, kind: 'plan', summary: 'Plan p1 done: Read the profile (1 of 2 done).' } }),
      ]);
      await waitUntil(() => runs.some((r) => (r.plan as { done?: number } | undefined)?.done === 1));
      const changed = runs.find((r) => (r.plan as { done?: number } | undefined)?.done === 1)!;
      expect((changed.plan as { items: Array<{ status: string }> }).items.map((i) => i.status)).toEqual(['done', 'doing']);
    } finally {
      sub.unsubscribe();
    }
  });

  it('a run without a plan sends plan null once, and the run event still has its live columns', async () => {
    const { id: userId } = await login('noplan');
    const run = await prisma.run.create({ data: { userId, goal: 'No plan', status: 'running', startedAt: new Date() } });
    const runs: Array<Record<string, unknown>> = [];
    const sub = app.get(RunLiveController).stream(userId, run.id).subscribe((e) => {
      if (e.type === 'run') runs.push(e.data as Record<string, unknown>);
    });
    try {
      await waitUntil(() => runs.length >= 1);
      expect(runs[0]!.plan).toBeNull();
      expect(runs[0]!.status).toBe('running');
    } finally {
      sub.unsubscribe();
    }
  });
});

async function waitUntil(ok: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}
