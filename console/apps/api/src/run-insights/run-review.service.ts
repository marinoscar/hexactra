import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { NotificationsService } from '@marinoscar/platform-api/notifications';
import { SettingsResolver } from '@marinoscar/platform-api/settings';
import { DEFAULT_SERVER_TIME_ZONE } from '@marinoscar/platform-contract/timezone';

import { HelperModels } from '../ai-helpers/helper-models';
import { RUN_WEEKLY_REVIEW_EVENT } from '../platform/notifications/hexactra.notifications';
import { snapshotBudgetView } from '../policies/policy-snapshot';
import { PrismaService } from '../prisma/prisma.service';
import { maskSensitive } from '../tasks/mask';
import { healthCheckOn } from '../tasks/task-health';
import { diagnoseRun, type DiagnosticStep } from './run-diagnostics';
import { RUN_SELECT, runDatasetRow, type RunRow } from './run-dataset.source';
import { maskFinding } from './run-insights.service';
import { RUN_REVIEW_FEATURE_ID, REVIEW_SUMMARY_INSTRUCTIONS, reviewSummaryInput, cleanSummary } from './run-review.feature';
import { computeRunReview, readRunReview, reviewHeadline, reviewWeek, REVIEW_TOP, type ReviewRun, type ReviewWeek, type RunReview } from './run-review';

/** At most this many runs are read for one week (the newest). */
export const RUN_REVIEW_MAX_RUNS = 2_000;
/** Steps read per run, as the findings route reads them. */
const MAX_STEPS_PER_RUN = 2_000;
/** An owner is considered by the weekly job when they have a run created this recently. */
const ACTIVE_WITHIN_MS = 15 * 86_400_000;

const m = (s: string | null | undefined) => (s === null || s === undefined ? null : maskSensitive(s).text);

/** A week key: YYYY-MM-DD. */
export const WEEK_KEY = /^\d{4}-\d{2}-\d{2}$/;

export interface RunReviewListItem {
  weekStart: string;
  computedAt: string;
  notifiedAt: string | null;
  runs: number;
  findings: number;
  top: string | null;
}

/** The export: the review plus the run dataset tables of the week, the file `scripts/runs/analyze-dataset.mjs` reads. */
export interface RunReviewExport {
  type: 'hexactra.run-review';
  formatVersion: 1;
  review: RunReview;
  datasets: { runs: { rows: Record<string, unknown>[] }; findings: { rows: Record<string, unknown>[] } };
}

/**
 * The weekly run review (E59.7, #1298): computes, stores and serves one review per owner and week, and tells the owner once.
 * Only server-recorded facts reach `computeRunReview` (the steps' `reasoning` is never selected). The AI paragraph is optional: it
 * reads the computed review only, and is absent when AI is off or the call fails. Nothing here touches a run.
 */
@Injectable()
export class RunReviewService {
  private readonly log = new Logger(RunReviewService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly settings?: SettingsResolver,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly helpers?: HelperModels,
    @Optional() private readonly modules?: ModuleRef,
  ) {}

  private db(userId: string) {
    return this.prisma.forUser({ userId });
  }

  /** The owner's zone: the profile's, else the server default. */
  async timeZoneOf(userId: string): Promise<string> {
    try {
      return (await this.settings?.resolveUserTimeZone(userId)) || DEFAULT_SERVER_TIME_ZONE;
    } catch {
      return DEFAULT_SERVER_TIME_ZONE;
    }
  }

  /** The runs of a week as the rules read them, plus the dataset rows of the export. */
  private async weekRuns(userId: string, week: Pick<ReviewWeek, 'from' | 'to'>, nowMs: number): Promise<{ runs: ReviewRun[]; rows: RunRow[]; findings: Map<string, ReturnType<typeof maskFinding>[]> }> {
    const rows = (await this.db(userId).run.findMany({
      where: { userId, createdAt: { gte: week.from, lt: week.to }, trigger: { not: 'benchmark' } },
      select: { ...RUN_SELECT, modelTime: true, task: { select: { name: true, goal: true, health: { select: { enabled: true } } } }, recording: { select: { status: true, frames: true, longestGapMs: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: RUN_REVIEW_MAX_RUNS,
    })) as unknown as (RunRow & { modelTime: unknown; task: { name: string; goal: string; health: { enabled: boolean | null } | null } | null; recording: { status: string; frames: number; longestGapMs: number } | null })[];
    const runs: ReviewRun[] = [];
    const findings = new Map<string, ReturnType<typeof maskFinding>[]>();
    for (const r of rows) {
      // Never `reasoning`: the model's words are not a fact the review reads.
      const steps = (await this.prisma.runStep.findMany({
        where: { runId: r.id },
        orderBy: { seq: 'asc' },
        take: MAX_STEPS_PER_RUN,
        select: { seq: true, kind: true, action: true, args: true, ok: true, summary: true, phase: true, durationMs: true, createdAt: true, notifiedRecord: { select: { notified: true } } },
      })) as (DiagnosticStep & { durationMs: number | null; notifiedRecord: { notified: unknown } | null })[];
      let found: ReturnType<typeof maskFinding>[] = [];
      try {
        const budget = snapshotBudgetView(r.policySnapshot as never, { ...r, costUsd: Number(r.costUsd) } as never, nowMs);
        found = diagnoseRun({ startedAt: r.startedAt, budget }, steps).map(maskFinding);
      } catch {
        found = [];
      }
      findings.set(r.id, found);
      runs.push({
        id: r.id,
        taskId: r.taskId,
        taskName: r.task?.name ?? null,
        goal: r.task?.goal ?? r.goal,
        status: r.status,
        stopReason: r.stopReason,
        createdAt: r.createdAt,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        activeMs: r.activeMs,
        modelMs: r.modelMs,
        modelCalls: r.modelCalls,
        models: r.models,
        modelTime: r.modelTime,
        costUsd: Number(r.costUsd),
        steps: steps.map((s) => ({ seq: s.seq, kind: s.kind, action: s.action, ok: s.ok, summary: m(s.summary), durationMs: s.durationMs, at: s.createdAt, args: s.args, notified: s.notifiedRecord?.notified ?? null })),
        findings: found.map((f) => ({ code: f.code, severity: f.severity })),
        recording: r.recording,
        // The task's Health check (E59.2): the owner's switch, else its default rule.
        healthCheck: r.task ? healthCheckOn(r.task, r.task.health?.enabled ?? null) : null,
      });
    }
    return { runs, rows, findings };
  }

  /** Compute (and store) the review of a week. Idempotent per owner and week: a second call replaces the stored review. */
  async compute(userId: string, week: ReviewWeek, opts: { now?: Date; orgId?: string | null } = {}): Promise<RunReview> {
    const now = opts.now ?? new Date();
    const { runs } = await this.weekRuns(userId, week, now.getTime());
    const review = computeRunReview(runs, week, now.getTime());
    review.summary = await this.aiSummary(userId, review, opts.orgId ?? null);
    const json = review as unknown as Prisma.InputJsonValue;
    await this.prisma.runReview.upsert({
      where: { userId_weekStart: { userId, weekStart: week.weekStart } },
      create: { userId, weekStart: week.weekStart, timeZone: week.timeZone, review: json, computedAt: now },
      update: { timeZone: week.timeZone, review: json, computedAt: now },
    });
    return review;
  }

  /** The optional paragraph (E59.7): from the computed review only; null when AI is off, not usable, or the call fails. */
  private async aiSummary(userId: string, review: RunReview, orgId: string | null): Promise<string | null> {
    if (!review.overall.runs || !this.modules) return null;
    try {
      const { AiService } = require('@marinoscar/platform-api/ai') as typeof import('@marinoscar/platform-api/ai');
      let ai: InstanceType<typeof AiService> | null = null;
      try {
        ai = this.modules.get(AiService, { strict: false });
      } catch {
        ai = null;
      }
      if (!ai) return null;
      const target = this.helpers ? await this.helpers.target(userId, 'title') : {};
      const response = await ai.forUser(userId, { feature: RUN_REVIEW_FEATURE_ID, ...(orgId ? { orgId } : {}) }).respond({ ...target, instructions: REVIEW_SUMMARY_INSTRUCTIONS, input: reviewSummaryInput(review), maxOutputTokens: 600 });
      return cleanSummary(response.outputText);
    } catch (e) {
      this.log.warn(`weekly review ${review.weekStart}: no summary written: ${e instanceof Error ? e.name : 'error'}`);
      return null;
    }
  }

  /** The owner's stored reviews, newest week first. */
  async list(userId: string, limit = 26): Promise<RunReviewListItem[]> {
    const rows = await this.db(userId).runReview.findMany({ where: { userId }, orderBy: { weekStart: 'desc' }, take: limit });
    return rows.map((r) => {
      const review = readRunReview(r.review);
      return { weekStart: r.weekStart, computedAt: r.computedAt.toISOString(), notifiedAt: r.notifiedAt?.toISOString() ?? null, runs: review?.overall.runs ?? 0, findings: review?.findings.length ?? 0, top: review?.findings[0]?.title ?? null };
    });
  }

  /** One stored review; `latest` for the newest. 404 `RUN_REVIEW_NOT_FOUND`. */
  async get(userId: string, week: string): Promise<RunReview> {
    const row =
      week === 'latest'
        ? await this.db(userId).runReview.findFirst({ where: { userId }, orderBy: { weekStart: 'desc' } })
        : await this.db(userId).runReview.findFirst({ where: { userId, weekStart: week } });
    const review = row ? readRunReview(row.review) : null;
    if (!review) throw new NotFoundException({ code: 'RUN_REVIEW_NOT_FOUND', message: 'No review for that week yet' });
    return review;
  }

  /** The owner asks for last week's review now (the page's "Compute now"): computed and stored, nobody is notified. */
  async computeNow(userId: string, now = new Date()): Promise<RunReview> {
    const week = reviewWeek(now, await this.timeZoneOf(userId));
    return this.compute(userId, week, { now });
  }

  /** The export of a stored week: the review and the week's run dataset rows (runs and findings), masked like the dataset. */
  async exportJson(userId: string, week: string): Promise<RunReviewExport> {
    const review = await this.get(userId, week);
    const { rows, findings } = await this.weekRuns(userId, { from: new Date(review.from), to: new Date(review.to) }, Date.now());
    return {
      type: 'hexactra.run-review',
      formatVersion: 1,
      review,
      datasets: {
        runs: { rows: rows.map((r) => runDatasetRow(r) as Record<string, unknown>) },
        findings: { rows: rows.flatMap((r) => (findings.get(r.id) ?? []).map((f) => ({ run_id: r.id, code: f.code, severity: f.severity, title: f.title, detail: f.detail, seq_from: f.seqFrom, seq_to: f.seqTo, steps_spent: f.stepsSpent }))) },
      },
    };
  }

  /**
   * The weekly job: every owner with a recent run whose last week's review is due (Monday 08:00 their time, or later if the job was
   * down) and not yet stored gets it computed, stored and, in a week with runs, one notification. Returns how many were computed.
   */
  async sweep(now = new Date()): Promise<number> {
    const owners = await this.prisma.run.findMany({ where: { createdAt: { gte: new Date(now.getTime() - ACTIVE_WITHIN_MS) }, trigger: { not: 'benchmark' } }, distinct: ['userId'], select: { userId: true } });
    let done = 0;
    for (const { userId } of owners) {
      try {
        const week = reviewWeek(now, await this.timeZoneOf(userId));
        if (now < week.dueAt) continue;
        const existing = await this.prisma.runReview.findUnique({ where: { userId_weekStart: { userId, weekStart: week.weekStart } }, select: { id: true } });
        if (existing) continue;
        const review = await this.compute(userId, week, { now });
        done += 1;
        if (review.overall.runs > 0) await this.notify(userId, review);
      } catch (e) {
        this.log.warn(`weekly review: owner skipped this time: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return done;
  }

  /** One notification (browser, push, email) with the top findings; `notified_at` records it. Never throws. */
  async notify(userId: string, review: RunReview): Promise<void> {
    if (!this.notifications) return;
    try {
      const { title, lines } = reviewHeadline(review);
      const base = (this.config?.get<string>('appUrl') ?? '').replace(/\/+$/, '');
      await this.notifications.notifyNow(RUN_WEEKLY_REVIEW_EVENT, userId, {
        weekStart: review.weekStart,
        title,
        lines: lines.slice(0, REVIEW_TOP),
        reviewUrl: `${base}/runs/review?week=${encodeURIComponent(review.weekStart)}`,
        summary: review.summary,
      });
      await this.prisma.runReview.updateMany({ where: { userId, weekStart: review.weekStart }, data: { notifiedAt: new Date() } });
    } catch (e) {
      this.log.warn(`weekly review ${review.weekStart}: the notification failed: ${e instanceof Error ? e.name : 'error'}`);
    }
  }
}
