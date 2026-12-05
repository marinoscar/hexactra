import {
  ConflictException,
  Controller,
  Get,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Res,
  Sse,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
  type MessageEvent,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth, CurrentUser } from '@marinoscar/platform-api/identity';
import type { FastifyReply } from 'fastify';
import { Prisma } from '@prisma/client';
import { Observable } from 'rxjs';

import { FabricClient, FabricError, type FabricHost } from '../fabric/fabric.client';
import { PrismaService } from '../prisma/prisma.service';
import { readSnapshot, snapshotBudgetView } from '../policies/policy-snapshot';
import { runTierView } from '../policies/run-tier-view';
import { withCost } from '../tasks/run-cost';
import { runPlanView, type RunPlanView } from '../tasks/run-plan.view';
import { runTiming, tiersByModel, type RunTiming } from '../tasks/run-timing';
import { RUN_ARTIFACT_STORE, type RunArtifactStore } from '../tasks/run-delete.service';
import { STEP_QUESTION_SELECT, stepView } from '../tasks/run-trace.view';
import { FabricSession } from './fabric-session';
import { fabricLiveFrameCall, LiveStreamHub, type LiveEvent } from './live-stream';

const POLL_MS = 1_000;
const HEARTBEAT_MS = 15_000;
/** How often a live run's `run` event carries a fresh "Where the time went" (#1355). */
export const TIMING_MS = 10_000;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
/** How often an open live stream looks whether its run still has that browser. */
const LIVE_CHECK_MS = 2_000;
const LIVE_KEEPALIVE_MS = 15_000;

/** One message of the live stream: a 4-byte big-endian header length, the JSON header, then `size` bytes (a frame's JPEG). */
export function liveMessage(head: Record<string, unknown>, body?: Buffer): Buffer {
  const json = Buffer.from(JSON.stringify(body ? { ...head, size: body.length } : head));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(json.length, 0);
  return body ? Buffer.concat([len, json, body]) : Buffer.concat([len, json]);
}

/**
 * 404 for a run that is not the caller's, BEFORE a stream's headers go out
 * (Nest's SSE writes them before the handler runs). Placed above `@Auth`, so
 * it runs after authentication.
 */
@Injectable()
export class RunOwnerGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ user?: { id: string }; params: { id?: string } }>();
    if (!req.user || !req.params.id) return true;
    const found = await this.prisma.forUser({ userId: req.user.id }).run.count({ where: { id: req.params.id } });
    if (!found) throw new NotFoundException({ code: 'RUN_NOT_FOUND', message: 'Run not found' });
    return true;
  }
}

/**
 * The live view of a run: an event stream of its status and new steps, a
 * fresh screenshot of its browser, and where a person can take over.
 */
@ApiTags('Runs')
@Controller('runs')
export class RunLiveController {
  /** The live streams (#1300): one feed per fabric session, shared by every page watching it. */
  readonly live: LiveStreamHub;

  constructor(
    private readonly prisma: PrismaService,
    private readonly fabric: FabricClient,
    @Optional() @Inject(RUN_ARTIFACT_STORE) private readonly artifacts?: RunArtifactStore,
  ) {
    this.live = new LiveStreamHub(fabricLiveFrameCall(fabric));
  }

  private async ownRun(userId: string, id: string) {
    const run = await this.prisma.forUser({ userId }).run.findFirst({
      where: { id },
      select: { id: true, status: true, sessionId: true, hostId: true, stepCount: true, result: true, error: true, handoffId: true, cancelRequested: true, activity: true, costUsd: true, costKnown: true, modelCalls: true, stopReason: true, inputTokens: true, outputTokens: true, activeMs: true, activeSince: true, policySnapshot: true, currentTier: true, escalations: true },
    });
    if (!run) throw new NotFoundException({ code: 'RUN_NOT_FOUND', message: 'Run not found' });
    return withCost(run);
  }

  /** What a `run` event carries: the run's live columns, its budget (#404) and its tier (#408); never the policy snapshot. */
  private liveView(run: Awaited<ReturnType<RunLiveController['ownRun']>>) {
    const { policySnapshot, activeSince: _since, ...rest } = run;
    const snapshot = readSnapshot(policySnapshot);
    return { ...rest, budget: snapshotBudgetView(snapshot, run), tier: runTierView(snapshot, run) };
  }

  /** The run's plan (#1355): `transcript->'plan'` only, never the rest of the memory, masked as `GET /runs/:id` returns it. */
  private async livePlan(userId: string, id: string): Promise<RunPlanView | null> {
    const rows = await this.prisma.$queryRaw<{ plan: unknown }[]>(Prisma.sql`SELECT transcript->'plan' AS plan FROM runs WHERE id = ${id}::uuid AND user_id = ${userId}::uuid`);
    return runPlanView(rows[0]?.plan ? { plan: rows[0].plan } : null);
  }

  /** Where the run's time went so far (#1355): the same `runTiming` as `GET /runs/:id`. */
  private async liveTiming(userId: string, id: string, nowMs: number): Promise<RunTiming | null> {
    const r = await this.prisma.forUser({ userId }).run.findFirst({
      where: { id },
      select: { startedAt: true, finishedAt: true, createdAt: true, activeMs: true, activeSince: true, modelMs: true, modelCalls: true, models: true, modelTime: true, policySnapshot: true, steps: { orderBy: { seq: 'asc' }, select: { kind: true, action: true, durationMs: true, summary: true, createdAt: true } } },
    });
    return r ? runTiming(r, r.steps, tiersByModel(readSnapshot(r.policySnapshot)), nowMs) : null;
  }

  /**
   * `run` events (status changes and what it is doing now, #379) and `step` events (each new step), then
   * the stream ends once the run is final. Reconnecting replays the current
   * state and every step, so a client simply renders what arrives. A `run` event
   * also carries the plan when it changed and, every `TIMING_MS`, where the
   * time went so far (#1355); the page merges what an event has.
   */
  @Sse(':id/stream')
  @UseGuards(RunOwnerGuard)
  @Auth({ permissions: ['runs:read'] })
  stream(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string): Observable<MessageEvent> {
    return new Observable<MessageEvent>((observer) => {
      let lastSeq = 0;
      let lastState = '';
      let closed = false;
      let sinceBeat = 0;
      let lastPlan = '';
      let timingAt = -Infinity;
      const tick = async () => {
        if (closed) return;
        try {
          const run = await this.ownRun(userId, id);
          const rows = await this.prisma.runStep.findMany({ where: { runId: id, seq: { gt: lastSeq } }, orderBy: { seq: 'asc' }, take: 200, include: { question: { select: STEP_QUESTION_SELECT } } });
          // The same step view as GET /runs/:id (#541): the masked question, `hasScreenshot`, never the object key.
          const steps = rows.map(stepView);
          for (const s of steps) {
            observer.next({ type: 'step', id: `step-${s.seq}`, data: s });
            lastSeq = s.seq;
          }
          const view: ReturnType<RunLiveController['liveView']> & { plan?: RunPlanView | null; timing?: RunTiming | null } = this.liveView(run);
          // The plan (#1355): the harness saves it with each step, so it is read again only when steps arrived (and at the start).
          let planChanged = false;
          if (steps.length > 0 || lastPlan === '') {
            const plan = await this.livePlan(userId, id);
            const key = JSON.stringify(plan);
            if (key !== lastPlan) {
              view.plan = plan;
              planChanged = true;
              lastPlan = key;
            }
          }
          // Where the time went so far (#1355): every TIMING_MS while the run is live, and once more at its end.
          const now = Date.now();
          let timingDue = false;
          if (now - timingAt >= TIMING_MS || TERMINAL.has(run.status)) {
            view.timing = await this.liveTiming(userId, id, now);
            timingAt = now;
            timingDue = true;
          }
          // Not the budget itself: its active time moves every tick (the page ticks it on its own).
          const state = JSON.stringify([run.status, run.stepCount, run.result, run.error, run.handoffId, run.cancelRequested, run.activity, run.costUsd, run.modelCalls, run.stopReason, run.inputTokens, run.outputTokens, view.tier, run.currentTier, run.escalations, view.budget?.over ?? null]);
          if (state !== lastState || planChanged || timingDue) {
            observer.next({ type: 'run', data: view });
            lastState = state;
            sinceBeat = 0;
          } else if ((sinceBeat += POLL_MS) >= HEARTBEAT_MS) {
            observer.next({ type: 'heartbeat', data: {} });
            sinceBeat = 0;
          }
          if (TERMINAL.has(run.status)) {
            observer.complete();
            return;
          }
        } catch (e) {
          observer.error(e);
          return;
        }
        timer = setTimeout(() => void tick(), POLL_MS);
      };
      let timer: NodeJS.Timeout | undefined = setTimeout(() => void tick(), 0);
      return () => {
        closed = true;
        if (timer) clearTimeout(timer);
      };
    });
  }

  /**
   * A fresh JPEG of the run's browser (live runs only). Never stored. Also
   * while the run waits for its person, when they most need to see the page;
   * the fabric refuses it only while a secret is being asked for (#525).
   */
  @Get(':id/screenshot')
  @Auth({ permissions: ['runs:read'] })
  async screenshot(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Res() reply: FastifyReply): Promise<void> {
    const run = await this.ownRun(userId, id);
    if (!run.sessionId || TERMINAL.has(run.status)) {
      throw new ConflictException({ code: 'RUN_NOT_LIVE', message: 'The run has no live browser' });
    }
    try {
      // A picture never waits for a person to release the desktop: it is taken while they hold it (#525), and a fabric that refuses says so at once.
      const op = await new FabricSession(this.fabric).act(run.sessionId, { type: 'screenshot' }, 20_000, { waitForTakeover: false });
      const artifactId = op.result?.artifact_id;
      if (op.state !== 'succeeded' || typeof artifactId !== 'string') {
        throw new ConflictException({ code: 'SCREENSHOT_FAILED', message: op.error ?? `The screenshot ${op.state}` });
      }
      const res = await this.fabric.raw('GET', `/v1/artifacts/${artifactId}`, { retries: 0 });
      const bytes = Buffer.from(await res.arrayBuffer());
      await reply.header('cache-control', 'no-store').type(res.headers.get('content-type') ?? 'image/jpeg').send(bytes);
    } catch (e) {
      if (e instanceof FabricError) throw new ConflictException({ code: 'SCREENSHOT_FAILED', message: e.message });
      throw e;
    }
  }

  /**
   * The run's browser as a live stream (E59.9, #1300): while the page reads it, the newest frame of the session's tab, up to 10 a
   * second while the page moves and about one a second while it stands still. The owner only (404 otherwise), live runs only (409).
   * The same picture as `GET /runs/:id/screenshot` (not masked; the fabric refuses it while a secret is asked for or typed), and
   * never stored. A `fallback` message (then the end of the stream) tells the page to use the screenshot instead: the node's agent
   * or extension, or the fabric, is older than the live stream. An `end` message: the run has no live browser any more.
   * Body: `application/octet-stream`, messages framed as in `liveMessage`.
   */
  @Get(':id/live')
  @UseGuards(RunOwnerGuard)
  @Auth({ permissions: ['runs:read'] })
  async liveStream(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Res() reply: FastifyReply): Promise<void> {
    const run = await this.ownRun(userId, id);
    const sessionId = run.sessionId;
    if (!sessionId || TERMINAL.has(run.status)) {
      throw new ConflictException({ code: 'RUN_NOT_LIVE', message: 'The run has no live browser' });
    }
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff' });
    let closed = false;
    let unwatch: () => void = () => undefined;
    const timers: NodeJS.Timeout[] = [];
    const close = (last?: Record<string, unknown>) => {
      if (closed) return;
      closed = true;
      unwatch();
      for (const t of timers) clearInterval(t);
      if (last && !raw.destroyed) raw.write(liveMessage(last));
      raw.end();
    };
    raw.on('close', () => close());
    unwatch = this.live.watch(sessionId, (e: LiveEvent) => {
      if (closed) return;
      if (e.kind === 'unsupported') return close({ type: 'fallback', reason: 'node_outdated' });
      if (e.kind === 'withheld') return void raw.write(liveMessage({ type: 'withheld' }));
      raw.write(liveMessage({ type: 'frame', seq: e.frame.seq, width: e.frame.width, height: e.frame.height, capturedAt: e.frame.capturedAt }, e.frame.bytes));
    });
    // The run ended, or its browser is another session now: this stream is over (the page opens a new one).
    timers.push(
      setInterval(() => {
        void this.prisma
          .forUser({ userId })
          .run.findFirst({ where: { id }, select: { status: true, sessionId: true } })
          .then((now) => {
            if (!now || TERMINAL.has(now.status) || now.sessionId !== sessionId) close({ type: 'end' });
          })
          .catch(() => undefined);
      }, LIVE_CHECK_MS),
      setInterval(() => !closed && raw.write(liveMessage({ type: 'keepalive' })), LIVE_KEEPALIVE_MS),
    );
    for (const t of timers) t.unref?.();
  }

  /**
   * The masked trace picture of one step (#541), from object storage. The owner only (404 for another
   * user's run, a missing step or a step without a picture); cacheable privately for an hour.
   */
  @Get(':id/steps/:seq/screenshot')
  @UseGuards(RunOwnerGuard)
  @Auth({ permissions: ['runs:read'] })
  async stepScreenshot(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Param('seq', ParseIntPipe) seq: number, @Res() reply: FastifyReply): Promise<void> {
    await this.ownRun(userId, id);
    const step = await this.prisma.runStep.findFirst({ where: { runId: id, seq }, select: { screenshotKey: true } });
    const found = step?.screenshotKey && this.artifacts ? await this.artifacts.get(step.screenshotKey) : null;
    if (!found) throw new NotFoundException({ code: 'SCREENSHOT_NOT_FOUND', message: 'This step has no screenshot' });
    await reply.header('cache-control', 'private, max-age=3600').type(found.contentType).send(found.bytes);
  }

  /** The host the run's browser is on, and whether its desktop can be opened in the console (to take over). */
  @Get(':id/viewer')
  @Auth({ permissions: ['runs:read'] })
  async viewer(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string): Promise<{ hostId: string | null; hostName: string | null; desktop: boolean }> {
    const run = await this.ownRun(userId, id);
    let hostId = run.hostId;
    if (!hostId && run.sessionId) {
      hostId = await this.fabric
        .request<{ host_id: string }>('GET', `/v1/sessions/${run.sessionId}`)
        .then((s) => s.host_id)
        .catch(() => null);
    }
    if (!hostId) return { hostId: null, hostName: null, desktop: false };
    const host = (await this.fabric.hosts().catch(() => [] as FabricHost[])).find((h) => h.id === hostId);
    return { hostId, hostName: host?.name ?? null, desktop: Boolean(host?.desktop) };
  }
}
