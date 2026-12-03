// Site sign-in routines (E59.1, #1292): the console's store of the package's `SignInRoutine` (`kg_sign_in_routines`), learned at the end of a
// clean signed-in run and read by the runner, which replays it without a model call per step (runner/host/kgraph/sign-in-routine.ts).
//
// Gated like the rest of the Knowledge Graph: only a run whose Knowledge Graph mode is not `off` (a saved task in `learn` or `reuse`, or a
// chat or one-off run with the everyday switch on) learns or replays one, and never a benchmark trial. With the switches off nothing is read
// or written and a run is byte-identical. A failure here is logged and counted, never a failed run.
//
// Built only from server-recorded facts: the run's own step rows (tool names, selectors, ok, the busy-wait notes) and the site of the saved
// login the run used (`runs.used_saved_logins`, an origin the browser reported). Never model text, page text or a value. Active without a
// review (docs/kgraph-sign-in.md, "Why no review"): a routine types only the saved login and a code from the owner's own mailbox or
// authenticator, and clicks only controls that read as sign-in controls; every action passes the run's gates.
import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { checkSignInRoutine, learnSignInRoutine, readSignInRoutine, type RecordedStep, type SignInRoutine } from '@marinoscar/hexactra-kgraph/sign-in';

import { registrableDomain } from '../approvals/approval-match';
import { PrismaService } from '../prisma/prisma.service';
import { consoleIsSensitive } from '../runner/host/kgraph/observer-port';
import { benchmarkIsolated } from '../runner/host/run-limits';
import { readUsedSavedLogins } from '../runner/saved-logins';
import { KgraphEnabledService } from './kgraph-enabled.service';

/** Replays in a row that did not match before a routine retires (the next clean signed-in run learns it again). */
export const ROUTINE_RETIRE_AFTER_MISSES = 3;

export type LearnOutcome =
  | { outcome: 'learned'; site: string; routineId: string; replaced: boolean }
  | { outcome: 'kept'; site: string }
  | { outcome: 'not_learned'; site: string | null; reason: string }
  | { outcome: 'off' };

/** A routine a run may replay. */
export interface ActiveRoutine {
  id: string;
  site: string;
  routine: SignInRoutine;
}

/** The facts of a run that decide whether it uses routines (the same as the Knowledge Graph's mode for it). */
export interface RoutineRunFacts {
  taskId: string | null;
  trigger: string;
  conversationId: string | null;
}

@Injectable()
export class KgraphSignInRoutines {
  private readonly log = new Logger(KgraphSignInRoutines.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly enabled?: KgraphEnabledService,
  ) {}

  /**
   * Whether this run learns and replays sign-in routines: its Knowledge Graph mode is `learn` or `reuse` (a saved task), or the everyday
   * switch is on (a chat or one-off run); never a benchmark trial (E56). Never throws: an error is false.
   */
  async usesRoutines(userId: string, run: RoutineRunFacts): Promise<boolean> {
    try {
      if (!this.enabled || benchmarkIsolated(run as never)) return false;
      const isTaskRun = run.taskId !== null && run.trigger !== 'chat' && !run.conversationId;
      if (isTaskRun) return (await this.enabled.modeFor({ userId, taskId: run.taskId, run: { isTaskRun } })) !== 'off';
      return await this.enabled.everydayFor(userId, { isTaskRun: false });
    } catch {
      return false;
    }
  }

  /**
   * After a run (KgraphAfterRun): a succeeded run that signed in with a saved login teaches its site's routine, unless the site already has an
   * active one. Best effort: never throws.
   */
  async afterRun(userId: string, runId: string, to: 'succeeded' | 'failed' | 'cancelled'): Promise<LearnOutcome> {
    try {
      if (to !== 'succeeded') return { outcome: 'off' };
      return await this.learnFromRun(userId, runId);
    } catch (err) {
      this.log.warn(`run ${runId}: sign-in routine not learned: ${err instanceof Error ? err.name : 'error'}`);
      return { outcome: 'off' };
    }
  }

  /** Learns the routine of one finished run (see `afterRun`). */
  async learnFromRun(userId: string, runId: string): Promise<LearnOutcome> {
    const db = this.prisma.forUser({ userId });
    const run = await db.run.findFirst({ where: { id: runId, userId }, select: { id: true, status: true, taskId: true, trigger: true, conversationId: true, usedSavedLogins: true } });
    if (!run || run.status !== 'succeeded') return { outcome: 'off' };
    if (!(await this.usesRoutines(userId, { taskId: run.taskId, trigger: String(run.trigger), conversationId: run.conversationId }))) return { outcome: 'off' };
    const used = readUsedSavedLogins(run.usedSavedLogins);
    if (used.length === 0) return { outcome: 'off' };
    const login = used[0]!;
    const site = registrableDomain(login.origin);
    if (!site) return { outcome: 'not_learned', site: null, reason: 'the saved login has no site' };
    const existing = await db.kgSignInRoutine.findFirst({ where: { userId, site }, select: { id: true, state: true } });
    if (existing?.state === 'active') return { outcome: 'kept', site };
    // The run was read as the owner's above, so its steps are the owner's.
    const rows = await this.prisma.runStep.findMany({ where: { runId }, orderBy: { seq: 'asc' }, select: { seq: true, kind: true, action: true, args: true, ok: true, summary: true } });
    const steps: RecordedStep[] = rows.map((r) => ({ seq: r.seq, kind: String(r.kind), action: r.action, args: (r.args ?? null) as Record<string, unknown> | null, ok: r.ok, summary: r.action === 'busy_wait' ? r.summary : null }));
    const learned = learnSignInRoutine({ site, login: login.itemName, steps });
    if (!learned.ok) return { outcome: 'not_learned', site, reason: learned.reason };
    const problems = checkSignInRoutine(learned.routine, consoleIsSensitive);
    if (problems.length) return { outcome: 'not_learned', site, reason: problems[0]! };
    const data = { state: 'active', routine: learned.routine as unknown as Prisma.InputJsonValue, sourceRunId: runId, replays: 0, misses: 0, lastUsedAt: null };
    const row = existing ? await db.kgSignInRoutine.update({ where: { id: existing.id }, data }) : await db.kgSignInRoutine.create({ data: { userId, site, ...data } });
    await this.audit(userId, 'kgraph.sign_in_routine.learned', row.id, { site, runId, steps: learned.routine.steps.length, code: learned.routine.code, replaced: Boolean(existing) });
    this.log.log(`run ${runId}: learned the sign-in routine for ${site} (${learned.routine.steps.length} steps)`);
    return { outcome: 'learned', site, routineId: row.id, replaced: Boolean(existing) };
  }

  /** The owner's active routines whose stored form this version replays (a malformed one is passed over). */
  async active(userId: string): Promise<ActiveRoutine[]> {
    const rows = await this.prisma.forUser({ userId }).kgSignInRoutine.findMany({ where: { userId, state: 'active' }, orderBy: { site: 'asc' }, select: { id: true, site: true, routine: true } });
    return rows.flatMap((r) => {
      const routine = readSignInRoutine(r.routine);
      return routine && routine.site === r.site ? [{ id: r.id, site: r.site, routine }] : [];
    });
  }

  /**
   * One replay's result: a clean one resets the misses; a mismatch counts one, and the third in a row retires the routine (the next clean
   * signed-in run learns it again). Best effort.
   */
  async recordReplay(userId: string, routineId: string, matched: boolean): Promise<void> {
    try {
      const db = this.prisma.forUser({ userId });
      const row = await db.kgSignInRoutine.findFirst({ where: { id: routineId, userId }, select: { misses: true, site: true } });
      if (!row) return;
      const misses = matched ? 0 : row.misses + 1;
      const retire = misses >= ROUTINE_RETIRE_AFTER_MISSES;
      await db.kgSignInRoutine.update({ where: { id: routineId }, data: { replays: { increment: 1 }, misses, lastUsedAt: new Date(), ...(retire ? { state: 'retired' } : {}) } });
      if (retire) await this.audit(userId, 'kgraph.sign_in_routine.retired', routineId, { site: row.site, misses });
    } catch (err) {
      this.log.warn(`sign-in routine ${routineId}: replay not recorded: ${err instanceof Error ? err.name : 'error'}`);
    }
  }

  private async audit(userId: string, action: string, targetId: string, meta: Record<string, unknown>): Promise<void> {
    try {
      await this.prisma.auditEvent.create({ data: { actorUserId: userId, action, targetType: 'kgraph_sign_in_routine', targetId, meta: meta as Prisma.InputJsonValue } });
    } catch {
      // An audit row never fails the caller.
    }
  }
}
