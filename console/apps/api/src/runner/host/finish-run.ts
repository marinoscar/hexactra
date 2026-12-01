// The host's ways of leaving a run: ending it, pausing it before the loop started, saving its memory, and the question broker mirror.
import { ConflictException } from '@nestjs/common';

import type { RunMemory } from './run-memory';
import { savedApprovalsLine } from '../../approvals/approval-runner';
import { LeaseLost, type RunLease } from '../lease';
import { hostOf } from '@marinoscar/hexactra-browser-agent/policy';
import type { FabricSession, CreatedHandoff } from '../fabric-session';
import type { RunPatch } from '../../tasks/tasks.service';
import type { QuestionSpec } from '../../questions/questions.contract';
import { answerSummary } from '../trace';
import { readUsedSavedLogins } from '../saved-logins';
import { RunUsage, type RunStopReason, type RunOutcome, type UsageDelta } from '@marinoscar/hexactra-agent';
import type { HostDeps } from './deps';
import { drainRunDownloads } from './files/drain';

/** Record the handoff in the question broker (the inbox and the channels read it there). Never fails the run. Returns the question's id, so the step that asked it links to it (#541); null without the broker or on a failure. */
export async function mirror(d: HostDeps, userId: string, runId: string, sessionId: string, created: CreatedHandoff, spec: QuestionSpec): Promise<string | null> {
  if (!d.questions) return null;
  try {
    const q = await d.questions.mirrorHandoff({ id: userId }, spec, created, { askedBy: `run:${runId}`, runId, fabricSessionId: sessionId });
    return q.id ?? null;
  } catch (e) {
    d.log.warn(`run ${runId}: could not mirror handoff ${created.id}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** The owner's answer as a step of the trace (#541): after the run's last step; not an action. Never fails the run. */
export async function recordAnswer(d: HostDeps, runId: string, questionId: string | null, facts: Parameters<typeof answerSummary>[0]): Promise<void> {
  try {
    // Once per question: a retried job that folds the same answer again (it died before the run left `waiting_human`) adds no second step (E38.3).
    if (questionId && (await d.prisma.runStep.count({ where: { runId, kind: 'handoff', action: 'answered', questionId } })) > 0) return;
    const last = await d.prisma.runStep.aggregate({ where: { runId }, _max: { seq: true } });
    await d.prisma.runStep.create({
      data: { runId, seq: (last._max.seq ?? 0) + 1, kind: 'handoff', action: 'answered', ok: facts.completed, summary: answerSummary(facts), durationMs: 0, ...(questionId ? { questionId } : {}) },
    });
  } catch (e) {
    d.log.warn(`run ${runId}: could not record the answer step: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Saves the memory and the usage of the chunk, conditional on the lease: a job that lost the run throws `LeaseLost` and writes nothing (E38.3). */
export async function saveMemoryRaw(d: HostDeps, userId: string, runId: string, memory: RunMemory, usage: UsageDelta, lease: RunLease): Promise<boolean> {
  memory.log = memory.log.slice(-200);
  const { count } = await d.prisma.forUser({ userId }).run.updateMany({
    where: { id: runId, ...lease.guard },
    data: {
      transcript: memory as never,
      inputTokens: { increment: usage.inputTokens },
      outputTokens: { increment: usage.outputTokens },
      cachedInputTokens: { increment: usage.cachedInputTokens },
      modelCalls: { increment: usage.modelCalls },
      // How long the model took (E54.0); `modelMs` is absent from a usage made before it existed.
      modelMs: { increment: Math.round(usage.modelMs ?? 0) },
      costUsd: { increment: usage.costUsd },
      // Only ever flips to false: one unpriced call makes the whole figure a lower bound.
      ...(usage.costKnown ? {} : { costKnown: false }),
    },
  });
  // The models this chunk used (E54.0), each once: one statement, so two chunks never lose each other's models. `unknown` (no model named) is
  // left out. After the guarded update: a job that lost the run wrote nothing above and writes nothing here.
  const models = Object.keys(usage.byModel ?? {}).filter((k) => k !== 'unknown').map((k) => k.slice(0, 160));
  if (count > 0 && models.length) {
    try {
      await d.prisma.$executeRaw`UPDATE runs SET models = ARRAY(SELECT DISTINCT m FROM unnest(models || ${models}::varchar(160)[]) AS m ORDER BY m) WHERE id = ${runId}::uuid AND user_id = ${userId}::uuid`;
    } catch (e) {
      d.log.warn(`run ${runId}: could not record the models used: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Calls and milliseconds per model (E58.27): added to what earlier chunks wrote, in one statement. Best effort, like the models above.
  const time = modelTimeDelta(usage);
  if (count > 0 && time) {
    try {
      await d.prisma.$executeRaw`UPDATE runs SET model_time = (
        SELECT jsonb_object_agg(k, jsonb_build_object('calls', c, 'ms', m)) FROM (
          SELECT k, SUM((v->>'calls')::bigint) AS c, SUM((v->>'ms')::bigint) AS m FROM (
            SELECT key AS k, value AS v FROM jsonb_each(COALESCE(runs.model_time, '{}'::jsonb))
            UNION ALL SELECT key, value FROM jsonb_each(${JSON.stringify(time)}::jsonb)
          ) x GROUP BY k
        ) y
      ) WHERE id = ${runId}::uuid AND user_id = ${userId}::uuid`;
    } catch (e) {
      d.log.warn(`run ${runId}: could not record the model time: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return count > 0;
}

/** This chunk's calls and milliseconds per model served (E58.27), or null without one. `unknown` (no model named) is left out. */
export function modelTimeDelta(usage: UsageDelta): Record<string, { calls: number; ms: number }> | null {
  const out: Record<string, { calls: number; ms: number }> = {};
  for (const [k, v] of Object.entries(usage.byModel ?? {})) {
    if (k === 'unknown' || !(v.calls > 0)) continue;
    out[k.slice(0, 160)] = { calls: v.calls, ms: Math.max(0, Math.round(v.ms ?? 0)) };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Pauses the run this job holds (E38.2): the memory and the usage of the chunk are saved, the status becomes `paused` (active time stops, as for
 * `waiting_human`) and the browser session is kept: it stays where it is. The job ends; Resume starts a new one. A run stopped or failed in the
 * meantime is not paused (`superseded`: the job has nothing more to do).
 */
export async function pauseRunRaw(d: HostDeps, userId: string, runId: string, patch: RunPatch): Promise<boolean> {
  try {
    await d.tasks.transition(userId, runId, 'paused', patch);
  } catch (e) {
    if (e instanceof ConflictException) return false;
    throw e;
  }
  d.log.log(`run ${runId}: paused`);
  return true;
}

/** Pauses a run before the loop started: nothing was used yet. */
export async function pauseEarly(d: HostDeps, userId: string, runId: string, memory: RunMemory, lease: RunLease, patch: RunPatch = {}): Promise<RunOutcome> {
  if (!(await saveMemoryRaw(d, userId, runId, memory, new RunUsage().drain(), lease))) throw new LeaseLost(runId);
  return (await pauseRunRaw(d, userId, runId, patch)) ? 'paused' : 'superseded';
}

export async function finishRun(d: HostDeps, userId: string, runId: string, sessionId: string | null, session: FabricSession, to: 'succeeded' | 'failed' | 'cancelled', patch: { result?: string; error?: string; stopReason?: RunStopReason; outputs?: Record<string, { value: unknown; ok: boolean; note?: string }>; outputsComplete?: boolean }): Promise<void> {
  // Agent files (E57.12): a finished download the run did not wait for is stored before its browser goes, and one still running is
  // cancelled and recorded. Only for a run with the file tools, never after Stop, and it never changes how the run ends.
  await drainRunDownloads(d, { userId, runId, sessionId, session, to });
  if (sessionId) await session.end(sessionId);
  const done = await d.tasks.transition(userId, runId, to, patch as RunPatch, { sessionEnded: sessionId !== null });
  d.log.log(`run ${runId}: ${to}`);
  // The saved result: it leads with a confirmed step the run carried out (#540).
  await d.notifier?.finished(userId, done, to, done.result ?? patch.error);
  // A scheduled run that signed in with a saved login (E37.3): one notification at the end of the run, grouped by site.
  try {
    const used = readUsedSavedLogins((done as { usedSavedLogins?: unknown }).usedSavedLogins);
    if (used.length > 0 && (done as { trigger?: string }).trigger === 'schedule') {
      await d.notifier?.savedLoginUsed?.(userId, done, used.map((u) => hostOf(u.origin) ?? u.origin));
    }
  } catch (e) {
    d.log.warn(`run ${runId}: could not tell the owner about the saved login: ${e instanceof Error ? e.message : String(e)}`);
  }
  // The Knowledge Graph (E46.7): a captured run that succeeded is compiled by a queue job. Never fails the run.
  await d.kgraphAfterRun?.finished(userId, runId, to).catch(() => undefined);
  // Site facts given in the run's block and named by its steps are marked used (E46.32). Never fails the run.
  await d.kgraphSiteFacts?.afterRun(userId, runId).catch(() => undefined);
  // Steps that went ahead on saved approvals (#555): one notification at the end of the run. Ask rules do not notify.
  try {
    const line = savedApprovalsLine((await d.approvals?.gateUsesOfRun(userId, runId)) ?? []);
    if (line) await d.notifier?.savedApprovalsUsed?.(userId, done, line);
  } catch (e) {
    d.log.warn(`run ${runId}: could not tell the owner about saved approvals: ${e instanceof Error ? e.message : String(e)}`);
  }
}
