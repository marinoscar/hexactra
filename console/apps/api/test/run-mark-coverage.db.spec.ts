// What the numbered marks covered (E55.5, #1109): each page screenshot adds its counts to `runs.mark_coverage` through the run store,
// and the run's trace and the run dataset carry them (counts only). A run from before they were counted has none.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { runDatasetRow } from '../src/run-insights/run-dataset.source';
import { PrismaRunStore } from '../src/runner/host/prisma-run-store';
import { RunLease } from '../src/runner/lease';
import { RunTraceService } from '../src/tasks/run-trace.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function newRun(): Promise<{ userId: string; runId: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `mark-coverage-${stamp}-${Math.random()}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  const userId = me.json<{ data: { id: string } }>().data.id;
  const run = await prisma.run.create({ data: { userId, goal: 'g', status: 'running' } });
  return { userId, runId: run.id };
}

const shot = (over: Partial<Record<string, number>> = {}) => ({ shots: 1, marks: 40, unnamed: 3, capped: 0, deep: 5, crossFrames: 1, namedByChrome: 2, ...over });

describe('the mark coverage of a run', () => {
  it('adds each screenshot\'s counts, and the trace and the dataset carry them', async () => {
    const { userId, runId } = await newRun();
    const lease = await RunLease.claim(prisma, userId, runId);
    const warn = jest.fn();
    const store = new PrismaRunStore({ prisma, log: { warn, log: jest.fn() } } as never, userId, runId, lease, {} as never);
    await store.addMarkCoverage(shot());
    await store.addMarkCoverage(shot({ marks: 120, capped: 1, deep: 0, crossFrames: 0, namedByChrome: 0 }));
    expect(warn).not.toHaveBeenCalled();
    const row = await prisma.run.findUniqueOrThrow({ where: { id: runId }, select: { markCoverage: true } });
    expect(row.markCoverage).toEqual({ shots: 2, marks: 160, unnamed: 6, capped: 1, deep: 5, crossFrames: 1, namedByChrome: 2 });

    const trace = await app.get(RunTraceService).build(userId, runId, { screenshots: 'none' });
    expect((trace.run as { usage: { markCoverage?: unknown } }).usage.markCoverage).toEqual({ shots: 2, marks: 160, unnamed: 6, capped: 1, deep: 5, crossFrames: 1, namedByChrome: 2 });
  });

  it('is absent for a run with no counts, in the trace and the dataset', async () => {
    const { userId, runId } = await newRun();
    const trace = await app.get(RunTraceService).build(userId, runId, { screenshots: 'none' });
    expect((trace.run as { usage: Record<string, unknown> }).usage).not.toHaveProperty('markCoverage');
    const cells = runDatasetRow({ markCoverage: null, models: [], costUsd: 0, goal: 'g', task: null, policySnapshot: null, modelMs: 0, inputTokens: 0, outputTokens: 0 } as never);
    expect([cells.mark_shots, cells.marks, cells.unnamed_marks, cells.capped_shots, cells.deep_marks, cells.cross_frames, cells.named_by_chrome]).toEqual([null, null, null, null, null, null, null]);
    const counted = runDatasetRow({ markCoverage: shot(), models: [], costUsd: 0, goal: 'g', task: null, policySnapshot: null, modelMs: 0, inputTokens: 0, outputTokens: 0 } as never);
    expect([counted.mark_shots, counted.marks, counted.unnamed_marks, counted.deep_marks, counted.named_by_chrome]).toEqual([1, 40, 3, 5, 2]);
  });

  it('never fails the run: a store error is logged', async () => {
    const warn = jest.fn();
    const broken = { run: { findFirst: async () => { throw new Error('db down'); }, updateMany: jest.fn() } };
    const store = new PrismaRunStore({ prisma: { forUser: () => broken }, log: { warn, log: jest.fn() } } as never, 'u', 'r', {} as never, {} as never);
    await expect(store.addMarkCoverage(shot())).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not count the mark coverage/));
  });
});
