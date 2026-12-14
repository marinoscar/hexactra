// The run's policy, snapshotted once at its first advance (#401), and the deployment's price table and budget ceilings.
import { benchmarkAgentMode, benchmarkIsolated } from './run-limits';
import { Prisma } from '@prisma/client';

import { balancedSpec, builtinPolicy, SYSTEM_DEFAULT_POLICY_REF } from '../../policies/builtin-policies';
import { readAppLimits, readSnapshot, type RunPolicySnapshot } from '../../policies/policy-snapshot';
import type { PrismaService } from '../../prisma/prisma.service';
import { mergePrices, priceTableOf, readUserPriceOverrides } from '../agent-pricing.settings';
import { computeEffectiveBudget, enforcementFor, isUnlimited, UNLIMITED_LOG_LINE, type BudgetCeilings } from '@marinoscar/hexactra-agent';
import type { PriceTable } from '@marinoscar/hexactra-agent';
import type { RunMemory } from './run-memory';
import { runConnections } from './connections/run-connections';
import { runWeb } from './web-availability';
import { runFiles } from './files-availability';
import { appCallsOffNote, runVoice } from './voice-availability';
import type { HostDeps } from './deps';
import { snapshotDecisionModelOf } from '../../decision-model/run-agent-mode.service';

  /**
   * The price table of a run: the admin's, with the run owner's own prices on top
   * (#735); read at the start of each job. Empty when unreadable (calls are then
   * unpriced, never free); unreadable user prices fall back to the admin's.
   */
export async function priceTable(d: HostDeps, userId?: string): Promise<PriceTable> {
    let table: PriceTable = {};
    try {
      table = priceTableOf(await d.systemSettings?.getNamespace('agentPricing'));
    } catch (e) {
      d.log.warn(`could not read the agent price table: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!userId) return table;
    try {
      return mergePrices(table, await readUserPriceOverrides(d.prisma, userId));
    } catch (e) {
      d.log.warn(`could not read the user's own model prices: ${e instanceof Error ? e.name : 'error'}`);
      return table;
    }
  }
  /** The deployment's budget ceilings; none when unreadable or when no settings service is wired. */
export async function ceilings(d: HostDeps): Promise<BudgetCeilings> {
    try {
      return (await d.systemSettings?.getNamespace('browserAgentCeilings')) ?? {};
    } catch (e) {
      d.log.warn(`could not read the budget ceilings: ${e instanceof Error ? e.message : String(e)}`);
      return {};
    }
  }

  /**
   * The agent policy the run runs under (#401), snapshotted onto the run at its
   * FIRST advance and never again: a later edit of the policy or of the user's
   * settings does not change a live run. Fall-through notes (a level that named
   * a deleted or foreign policy) go to the run's first log line.
   */
export async function policySnapshot(
  d: HostDeps,
  db: ReturnType<PrismaService['forUser']>, run: { id: string; userId: string; taskId: string | null; conversationId?: string | null; policyRef: string | null; policySource: RunPolicySnapshot['source'] | null; policySnapshot: Prisma.JsonValue | null; appLimits?: Prisma.JsonValue | null; trigger?: string | null; context?: Prisma.JsonValue | null; task: { policyRef: string | null; planning?: string | null } | null }, memory: RunMemory, orgId: string | null = null): Promise<RunPolicySnapshot> {
    const stored = readSnapshot(run.policySnapshot);
    if (stored) {
      // Upgrade an older snapshot once, then never change it: the effective budget (#404) and the model tiers (#403).
      let upgraded = stored;
      if (!upgraded.effectiveBudget) upgraded = { ...upgraded, effectiveBudget: computeEffectiveBudget(upgraded.spec.budget, await ceilings(d), enforcementFor(run.trigger)) };
      if (upgraded.resolvedTiers === undefined && d.modelTiers) upgraded = await withTiers(d, run.userId, upgraded);
      if (upgraded !== stored) await db.run.updateMany({ where: { id: run.id }, data: { policySnapshot: upgraded as never } });
      return upgraded;
    }
    let snapshot: RunPolicySnapshot;
    let notes: string[] = [];
    if (d.policies) {
      const resolved = await d.policies.forRun({
        userId: run.userId,
        taskId: run.taskId,
        policyRef: run.policyRef,
        policySource: run.policySource,
        taskPolicyRef: run.task ? run.task.policyRef : null,
      });
      snapshot = d.policies.snapshot(resolved);
      notes = resolved.notes;
      snapshot = await withTiers(d, run.userId, snapshot);
    } else {
      // Without a resolver (a runner built by hand): the system default.
      const b = builtinPolicy(SYSTEM_DEFAULT_POLICY_REF)!;
      snapshot = { schemaVersion: 1, ref: b.id, name: b.name, version: b.version, builtin: true, source: 'system_default', spec: balancedSpec(), tiers: null, takenAt: new Date().toISOString() };
      snapshot = await withTiers(d, run.userId, snapshot);
    }
    // What the run is held to: the policy's budget under the deployment's ceilings, fixed for the run (#404).
    // A chat run is interactive: the owner is present, so its budgets are soft, shown and never enforced (#537).
    snapshot = { ...snapshot, effectiveBudget: computeEffectiveBudget(snapshot.spec.budget, await ceilings(d), enforcementFor(run.trigger)) };
    // The limits of the AI app that started it (#464), recorded on the run at its start: the snapshot keeps them.
    const appLimits = readAppLimits(run.appLimits);
    if (appLimits) snapshot = { ...snapshot, appLimits };
    // The connections it may use (E39.7), as the task or chat lists them now: fixed for the run.
    // A benchmark trial gets neither (E56.1): it runs isolated from the owner's account.
    const isolated = benchmarkIsolated(run);
    const connections = isolated ? [] : await runConnections(d, run, appLimits);
    if (connections.length > 0) snapshot = { ...snapshot, connections };
    // Web search (E50.7): set up and switched on means offered, decided now and fixed for the run. Absent: off, and nothing changes.
    const web = isolated ? null : await runWeb(d, { userId: run.userId, orgId }, appLimits, snapshot.spec.budget.maxWebCalls ?? null);
    if (web) snapshot = { ...snapshot, web };
    // Agent files (E57.12): storage set up and `files.enabled` on means offered, decided now and fixed for the run. Absent: off, and nothing changes.
    const files = await runFiles(d, run, appLimits);
    if (files) snapshot = { ...snapshot, files };
    // The phone (E64.10): set up and switched on means offered, decided now and fixed for the run. Never a benchmark trial. Absent: off.
    const voice = isolated ? null : await runVoice(d, run, appLimits);
    if (voice) snapshot = { ...snapshot, voice };
    // An AI app's run without the phone only because of the app's `allowCalls` (E64.21): one log line says why, so the app can tell the owner.
    const callsOff = voice || isolated ? null : await appCallsOffNote(d, run, appLimits);
    if (callsOff) notes = [...notes, callsOff];
    // The run plan (E60.2): a task on `always` asks for a plan first; fixed for the run. Absent: `auto`.
    if (run.task?.planning === 'always') snapshot = { ...snapshot, planning: 'always' };
    // The agent mode (E62.8): resolved once, here, and recorded in `dm_runs`. Present only when it is not Standard, so a Standard run's
    // snapshot is as before. It follows the setting of the policy the run resolved to (E62.16), never the policy's spec. A benchmark trial
    // takes ONLY its arm's mode, frozen in the benchmark's config when it was created (E62.17): never the owner's settings now. A trial with
    // no such mode stays Standard and records nothing, as before.
    if (!isolated && d.agentModes) {
      const decisionModel = snapshotDecisionModelOf(await d.agentModes.forRunStart(run, orgId, snapshot.ref));
      if (decisionModel) snapshot = { ...snapshot, decisionModel };
    }
    const arm = isolated ? benchmarkAgentMode(run) : null;
    if (arm && d.agentModes?.forBenchmarkTrial) {
      const decisionModel = snapshotDecisionModelOf(await d.agentModes.forBenchmarkTrial(run, orgId, arm));
      if (decisionModel) snapshot = { ...snapshot, decisionModel };
    }
    // Compare-and-set: only the first writer's snapshot stands (a retried job re-reads it).
    const { count } = await db.run.updateMany({
      where: { id: run.id, policySnapshot: { equals: Prisma.DbNull } },
      data: { policyRef: snapshot.ref, policyVersion: snapshot.version, policySource: snapshot.source, policySnapshot: snapshot as never },
    });
    if (count === 0) {
      const fresh = await db.run.findFirst({ where: { id: run.id }, select: { policySnapshot: true } });
      const winner = readSnapshot(fresh?.policySnapshot);
      if (winner) return winner;
    }
    if (isUnlimited(snapshot.effectiveBudget!)) memory.log.unshift(UNLIMITED_LOG_LINE);
    for (const n of notes) memory.log.push(n);
    return snapshot;
  }

  /** The snapshot with its three model tiers resolved (#403): the models of the run are fixed here, once. */
export async function withTiers(d: HostDeps, userId: string, snapshot: RunPolicySnapshot): Promise<RunPolicySnapshot> {
    if (!d.modelTiers) return snapshot;
    try {
      const resolvedTiers = await d.modelTiers.resolve(userId, snapshot.spec);
      const tiers = Object.fromEntries(Object.entries(resolvedTiers).map(([t, r]) => [t, { provider: r.provider, model: r.modelId ?? r.model }]));
      // E59.6: a model that cannot drive a browser is noted, with the capable model a stalled run moves to. Absent when all are fit.
      const browserFit = (await d.modelTiers.browserFit?.(userId, snapshot.spec, resolvedTiers)) ?? null;
      return { ...snapshot, resolvedTiers, tiers, ...(browserFit ? { browserFit } : {}) };
    } catch (e) {
      // Without resolved tiers the platform's target resolver picks the model, as before.
      d.log.warn(`run: the model tiers could not be resolved: ${e instanceof Error ? e.message : String(e)}`);
      return snapshot;
    }
  }
