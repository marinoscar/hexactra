import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AiError, AiService } from '@marinoscar/platform-api/ai';
import type { Prisma } from '@prisma/client';
import { connectionProblem, problemOfStages } from '@app/shared/connection-problems';

import { ConnectionDiagnosticsService } from '../connections/connection-diagnostics.service';
import { FabricClient, FabricError } from '../fabric/fabric.client';
import { ModelTiersService } from '../policies/model-tiers.service';
import { PrismaService } from '../prisma/prisma.service';
import { readUsedSavedLogins } from '../runner/saved-logins';
import { SecretsPolicyService } from '../secrets/secrets-policy.service';
import { registrableDomain } from '../approvals/approval-match';
import { RunNotifier } from '../tasks/run-notifier';
import {
  CONNECTION_REPORT_MAX_AGE_MS,
  FIX,
  MODEL_PING_FAIL_TTL_MS,
  MODEL_PING_TTL_MS,
  noSavedLoginItem,
  nodeItems,
  PREFLIGHT_LEAD_MS,
  PREFLIGHT_RECENT_RUNS,
  preflightHeadline,
  preflightStatus,
  readPreflight,
  signedInSites,
  usedConnectionLabels,
  type PreflightCheck,
  type PreflightItem,
  type PreflightResult,
} from './preflight';
import { TASK_PREFLIGHT_FEATURE_ID } from './preflight.feature';

/** A schedule as the pre-flight reads it. */
interface DueSchedule {
  id: string;
  userId: string;
  taskId: string;
  nextRunAt: Date | null;
  policyRef: string | null;
  task: { id: string; name: string; goal: string; hostId: string | null; hostFallback: boolean; needsBrowser: string; policyRef: string | null };
}

type Part = { checked: PreflightCheck[]; items: PreflightItem[] };

/**
 * The pre-flight of scheduled runs (E59.3, #1294): `sweep` checks every enabled schedule that fires within the next ten minutes and
 * has no result for that firing yet, stores the result (`schedule_preflights`, one row per schedule) and, when something is wrong,
 * notifies the owner once (`tasks.preflight_failed`). It never changes a schedule or a run: the tick starts the run at its time and
 * adds the problems as a note (`notesFor`). Every check fails soft: an error is logged and the check left out.
 */
@Injectable()
export class PreflightService {
  private readonly log = new Logger(PreflightService.name);
  /** The answers of the model ping, per owner and model: `{ ok, until, code }`. */
  private readonly pings = new Map<string, { ok: boolean; until: number; code: string | null }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifier: RunNotifier,
    @Optional() private readonly modules?: ModuleRef,
  ) {}

  /** A provider of another module, or null when it is not in this app (a test module, a slice switched off). */
  private dep<T>(type: abstract new (...args: never[]) => T): T | null {
    try {
      return this.modules?.get(type as never, { strict: false }) ?? null;
    } catch {
      return null;
    }
  }

  /** The schedules whose next firing is within the lead time and not checked for it yet. */
  async due(now = new Date()): Promise<DueSchedule[]> {
    const rows = await this.prisma.taskSchedule.findMany({
      where: { enabled: true, nextRunAt: { gt: now, lte: new Date(now.getTime() + PREFLIGHT_LEAD_MS) } },
      select: { id: true, userId: true, taskId: true, nextRunAt: true, policyRef: true, preflight: { select: { firingAt: true } }, task: { select: { id: true, name: true, goal: true, hostId: true, hostFallback: true, needsBrowser: true, policyRef: true } } },
      take: 200,
    });
    return rows.filter((r) => !r.preflight || r.preflight.firingAt.getTime() !== r.nextRunAt?.getTime()).map(({ preflight: _p, ...r }) => r);
  }

  /** Whether any schedule is due a pre-flight (the per-minute cron enqueues the job only then). */
  async anyDue(now = new Date()): Promise<boolean> {
    return (await this.due(now)).length > 0;
  }

  /** Check every due schedule; returns how many were checked and how many need attention. */
  async sweep(now = new Date()): Promise<{ checked: number; attention: number }> {
    const due = await this.due(now);
    let attention = 0;
    // One fabric read per sweep: every schedule's node check reads the same hosts.
    const fabric = due.some((s) => s.task.needsBrowser !== 'never') ? await this.fabricFacts() : null;
    for (const s of due) {
      try {
        const result = await this.check(s, fabric, now);
        if (result.status === 'attention') attention += 1;
      } catch (e) {
        this.log.warn(`schedule ${s.id}: pre-flight failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { checked: due.length, attention };
  }

  /** One schedule's pre-flight for its next firing: stored, and the owner notified once when something is wrong. */
  async check(s: DueSchedule, fabric: Awaited<ReturnType<PreflightService['fabricFacts']>> | null, now = new Date()): Promise<PreflightResult> {
    const firingAt = s.nextRunAt ?? now;
    const recent = await this.prisma.run.findMany({
      where: { taskId: s.taskId, userId: s.userId, trigger: { not: 'benchmark' } },
      orderBy: { createdAt: 'desc' },
      take: PREFLIGHT_RECENT_RUNS,
      select: { id: true, usedSavedLogins: true },
    });
    const parts: Part[] = [];
    if (fabric) parts.push(nodeItems({ task: s.task, hosts: fabric.hosts, fabricVersion: fabric.version }));
    parts.push(await this.soft('connections', () => this.connections(s.userId, recent.map((r) => r.id))));
    parts.push(await this.soft('saved logins', () => this.savedLogins(s.userId, s.task.goal, recent)));
    parts.push(await this.soft('model', () => this.model(s.userId, s.policyRef ?? s.task.policyRef)));
    const items = parts.flatMap((p) => p.items);
    const checked = [...new Set(parts.flatMap((p) => p.checked))];
    const status = preflightStatus(items);
    const data = { firingAt, checkedAt: now, status, checked: checked as unknown as Prisma.InputJsonValue, items: items as unknown as Prisma.InputJsonValue };
    const prior = await this.prisma.schedulePreflight.findUnique({ where: { scheduleId: s.id }, select: { firingAt: true, notifiedAt: true } });
    const samefiring = prior?.firingAt.getTime() === firingAt.getTime();
    await this.prisma.schedulePreflight.upsert({
      where: { scheduleId: s.id },
      create: { scheduleId: s.id, ...data },
      update: { ...data, ...(samefiring ? {} : { notifiedAt: null }) },
    });
    if (status === 'attention' && !(samefiring && prior?.notifiedAt)) {
      await this.notifier.preflightFailed(s.userId, { scheduleId: s.id, taskId: s.taskId, taskName: s.task.name, firingAt: firingAt.toISOString(), line: preflightHeadline(items), problems: items.length, fixLink: items[0]?.fix?.link ?? null });
      await this.prisma.schedulePreflight.updateMany({ where: { scheduleId: s.id }, data: { notifiedAt: now } });
    }
    return readPreflight({ ...data, checked, items })!;
  }

  /** The stored result of each schedule for its current firing (a result of an earlier firing is not returned). */
  async forSchedules(schedules: readonly { id: string; nextRunAt: Date | null }[]): Promise<Map<string, PreflightResult>> {
    if (!schedules.length) return new Map();
    const rows = await this.prisma.schedulePreflight.findMany({ where: { scheduleId: { in: schedules.map((s) => s.id) } } });
    const next = new Map(schedules.map((s) => [s.id, s.nextRunAt?.getTime() ?? null]));
    const out = new Map<string, PreflightResult>();
    for (const r of rows) {
      if (next.get(r.scheduleId) !== r.firingAt.getTime()) continue;
      const p = readPreflight(r);
      if (p) out.set(r.scheduleId, p);
    }
    return out;
  }

  /** The note a run started at `firingAt` gets from its schedule's pre-flight: the problems found for that firing, else none. */
  async problemsFor(scheduleId: string, firingAt: Date | null): Promise<PreflightItem[]> {
    if (!firingAt) return [];
    try {
      const row = await this.prisma.schedulePreflight.findUnique({ where: { scheduleId } });
      if (!row || row.firingAt.getTime() !== firingAt.getTime()) return [];
      return readPreflight(row)?.items ?? [];
    } catch (e) {
      this.log.warn(`schedule ${scheduleId}: could not read its pre-flight: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  }

  private async soft(what: string, fn: () => Promise<Part>): Promise<Part> {
    try {
      return await fn();
    } catch (e) {
      this.log.warn(`pre-flight ${what} check skipped: ${e instanceof Error ? e.message : String(e)}`);
      return { checked: [], items: [] };
    }
  }

  /** The fabric's hosts and version; `hosts: null` when it cannot be reached; null when no fabric is configured. */
  async fabricFacts(): Promise<{ hosts: { id: string; name: string; version: string; online: boolean; draining?: boolean }[] | null; version: string | null } | null> {
    const fabric = this.dep(FabricClient);
    if (!fabric) return null;
    try {
      const hosts = await fabric.hosts({ timeoutMs: 10_000, retries: 0 });
      const version = await fabric.health().then((h) => h.version || null, () => null);
      return { hosts: hosts.map((h) => ({ id: h.id, name: h.name, version: h.version, online: h.online, draining: h.draining ?? false })), version };
    } catch (e) {
      if (e instanceof FabricError && e.kind === 'not_configured') return null;
      return { hosts: null, version: null };
    }
  }

  /** The connections the last runs used: active, and their last report (refreshed once when older than an hour) not failing. */
  private async connections(userId: string, runIds: string[]): Promise<Part> {
    if (!runIds.length) return { checked: [], items: [] };
    const steps = await this.prisma.runStep.findMany({ where: { runId: { in: runIds }, kind: 'action' }, select: { args: true }, take: 5_000 });
    const labels = usedConnectionLabels(steps);
    if (!labels.length) return { checked: [], items: [] };
    const rows = await this.prisma.forUser({ userId }).connection.findMany({ where: { label: { in: labels } } });
    const items: PreflightItem[] = [];
    const diagnostics = this.dep(ConnectionDiagnosticsService);
    for (const row of rows) {
      if (row.status !== 'active') {
        const code = row.status === 'paused' ? 'CONNECTION_PAUSED' : row.statusReason || 'CONNECTION_NEEDS_RECONNECT';
        items.push({ check: 'connection', code, text: `${row.label}: ${connectionProblem(code, { provider: row.provider }).text}`, fix: FIX.connections });
        continue;
      }
      let last = await this.prisma.connectionDiagnostic.findFirst({ where: { targetKind: 'connection', targetId: row.id }, orderBy: { createdAt: 'desc' }, select: { overall: true, stages: true, createdAt: true } });
      if (diagnostics && (!last || Date.now() - last.createdAt.getTime() > CONNECTION_REPORT_MAX_AGE_MS)) {
        try {
          const report = await diagnostics.diagnoseRow(row, 'health_job');
          last = { overall: report.overall, stages: report.stages as unknown as Prisma.JsonValue, createdAt: new Date() };
        } catch (e) {
          this.log.warn(`pre-flight: connection report failed: ${e instanceof Error ? e.name : 'error'}`);
        }
      }
      if (last?.overall === 'fail') {
        const code = problemOfStages(last.stages)?.code ?? 'UNKNOWN';
        items.push({ check: 'connection', code, text: `${row.label}: ${connectionProblem(code, { provider: row.provider }).text}`, fix: FIX.connections });
      }
    }
    return { checked: ['connection'], items };
  }

  /** Each site the goal names that the last runs signed into has a saved login now (the built-in store is asked; Vault by the last run). */
  private async savedLogins(userId: string, goal: string, recent: readonly { id: string; usedSavedLogins: unknown }[]): Promise<Part> {
    if (!recent.length) return { checked: [], items: [] };
    const asked = new Set((await this.prisma.question.findMany({ where: { runId: { in: recent.map((r) => r.id) }, kind: 'login' }, select: { runId: true } })).map((q) => q.runId));
    const runs = recent.map((r) => ({
      savedLoginSites: readUsedSavedLogins(r.usedSavedLogins).map((u) => registrableDomain(u.origin)).filter((d): d is string => !!d),
      askedForLogin: asked.has(r.id),
    }));
    const sites = signedInSites(goal, runs);
    if (!sites.length) return { checked: [], items: [] };
    const policy = this.dep(SecretsPolicyService);
    const provider = policy ? (await policy.providerOf(userId)).provider : null;
    const items: PreflightItem[] = [];
    if (provider === 'vault') {
      const conn = await this.prisma.secretsConnection.findFirst({ where: { userId, provider: 'vault' }, select: { status: true } });
      if (conn?.status !== 'connected') {
        return { checked: ['saved_login'], items: [{ check: 'saved_login', code: 'SECRETS_PROVIDER', text: 'Vault is not connected, so the run cannot use your saved logins and will ask you to sign in. Connect Vault again.', fix: FIX.secrets }] };
      }
      for (const s of sites) if (!s.savedLoginUsed) items.push(noSavedLoginItem(s.site, 'vault'));
      return { checked: ['saved_login'], items };
    }
    // Loaded only here, once the owner's provider is the built-in store: with the store switched off no Vault package is loaded.
    const { BuiltinSecretsProvider } = require('../secrets/builtin/store.provider') as typeof import('../secrets/builtin/store.provider');
    const store = this.dep(BuiltinSecretsProvider);
    if (!store) return { checked: [], items: [] };
    for (const s of sites) {
      const found = await store.lookup(userId, `https://${s.site}`, 'login').catch(() => null);
      const www = found && found.length ? found : await store.lookup(userId, `https://www.${s.site}`, 'login').catch(() => null);
      if (www === null) continue;
      if (!www.length) items.push(noSavedLoginItem(s.site, 'builtin'));
    }
    return { checked: ['saved_login'], items };
  }

  /** The policy's start model: usable, and it answers a one-line ping (cached an hour per owner and model). */
  private async model(userId: string, policyRef: string | null): Promise<Part> {
    const tiers = this.dep(ModelTiersService);
    if (!tiers) return { checked: [], items: [] };
    const effective = await tiers.effective(userId, policyRef ?? undefined);
    const tier = effective.tiers[effective.policy.startTier];
    if (!tier.usable) return { checked: ['model'], items: [{ check: 'model', code: 'MODEL_UNUSABLE', text: tier.problem ?? `The policy "${effective.policy.name}" has no usable model. Pick one on the Model tiers page.`, fix: FIX.models }] };
    if (!tier.provider || !tier.modelId) return { checked: ['model'], items: [] };
    const code = await this.ping(userId, tier.provider, tier.modelId);
    if (code === null) return { checked: ['model'], items: [] };
    return { checked: ['model'], items: [{ check: 'model', code: 'MODEL_UNREACHABLE', text: `The model ${tier.provider}:${tier.modelId} did not answer a test call (${code}). Check its key or pick another model.`, fix: FIX.models }] };
  }

  /** null: the model answered (or no AI service here); else the error code. Cached per owner and model. */
  private async ping(userId: string, provider: string, model: string): Promise<string | null> {
    const ai = this.dep(AiService);
    if (!ai) return null;
    const key = `${userId}:${provider}:${model}`;
    const cached = this.pings.get(key);
    if (cached && cached.until > Date.now()) return cached.ok ? null : cached.code;
    let code: string | null = null;
    try {
      await ai.forUser(userId, { feature: TASK_PREFLIGHT_FEATURE_ID }).respond({ provider, model, instructions: 'Answer with the single word OK.', input: 'ping', maxOutputTokens: 16 });
    } catch (e) {
      code = e instanceof AiError ? String(e.code) : 'ERROR';
    }
    this.pings.set(key, { ok: code === null, code, until: Date.now() + (code === null ? MODEL_PING_TTL_MS : MODEL_PING_FAIL_TTL_MS) });
    if (this.pings.size > 1_000) this.pings.delete(this.pings.keys().next().value!);
    return code;
  }
}

export type { PreflightResult };
