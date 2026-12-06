// Decision model usage (E62.5, #1400; console docs/decisions/decision-model.md): one upsert per call into the user's day and, for a call
// made in a run, into the run's row. Counts only: calls, failures, input tokens and an ESTIMATED cost. The cost is the backend's published
// input price times the tokens it reported: an estimate, never a bill. A user's rows are read and written through `PrismaService.forUser`;
// the administrator's totals are deployment-wide sums with no user id in the answer. Recording never throws into a run.
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

/** The UTC day of `at`, as a date at midnight UTC. */
export function usageDay(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}

/** One call, as counted. `failed`: the call did not give answers (any closed code). */
export interface DecisionUsageEvent {
  userId: string;
  /** The run the call was made in; absent for a call outside a run (the administrator's Test). */
  runId?: string | null;
  backend: string;
  modelVersion: string;
  failed: boolean;
  inputTokens: number;
  /** The estimated cost of this call in USD (an estimate, never a price as fact). */
  estimatedCostUsd: number;
  at?: Date;
}

/** A run's or a day's totals. `estimatedCostUsd` is an estimate. */
export interface DecisionUsageTotals {
  calls: number;
  failures: number;
  inputTokens: number;
  estimatedCostUsd: number;
}

/** Where the adapter records a call: the service below, or a test's recorder. */
export interface DecisionUsageSink {
  record(event: DecisionUsageEvent): Promise<void>;
}

const nonNegativeInt = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
const nonNegative = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

@Injectable()
export class DecisionUsage implements DecisionUsageSink {
  private readonly log = new Logger(DecisionUsage.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Counts one call in the user's day and, with `runId`, in the run's row. Never throws: a failure to count is logged by its name. */
  async record(event: DecisionUsageEvent): Promise<void> {
    const { userId, backend, modelVersion } = event;
    const failures = event.failed ? 1 : 0;
    const tokens = BigInt(nonNegativeInt(event.inputTokens));
    const cost = new Prisma.Decimal(nonNegative(event.estimatedCostUsd));
    const db = this.prisma.forUser({ userId });
    try {
      const day = usageDay(event.at ?? new Date());
      await db.dmUsageDaily.upsert({
        where: { userId_day_backend_modelVersion: { userId, day, backend, modelVersion } },
        create: { userId, day, backend, modelVersion, calls: 1, failures, inputTokens: tokens, estimatedCostUsd: cost },
        update: { calls: { increment: 1 }, failures: { increment: failures }, inputTokens: { increment: tokens }, estimatedCostUsd: { increment: cost } },
      });
      if (event.runId) {
        await db.dmRunUsage.upsert({
          where: { runId_backend_modelVersion: { runId: event.runId, backend, modelVersion } },
          create: { runId: event.runId, userId, backend, modelVersion, calls: 1, failures, inputTokens: tokens, estimatedCostUsd: cost },
          update: { calls: { increment: 1 }, failures: { increment: failures }, inputTokens: { increment: tokens }, estimatedCostUsd: { increment: cost } },
        });
      }
    } catch (err) {
      this.log.warn(`decision model usage not counted: ${err instanceof Error ? err.name : 'error'}`);
    }
  }

  /** One run's totals over every backend and version (zeros when the run made no call). */
  async runTotals(userId: string, runId: string): Promise<DecisionUsageTotals> {
    const r = await this.prisma.forUser({ userId }).dmRunUsage.aggregate({ where: { userId, runId }, _sum: { calls: true, failures: true, inputTokens: true, estimatedCostUsd: true } });
    return { calls: r._sum.calls ?? 0, failures: r._sum.failures ?? 0, inputTokens: Number(r._sum.inputTokens ?? 0), estimatedCostUsd: Number(r._sum.estimatedCostUsd ?? 0) };
  }

  /** The deployment's totals by day, backend and version, newest first, for the last `days` UTC days. No user. */
  async totals(now: Date, days: number): Promise<(DecisionUsageTotals & { day: string; backend: string; modelVersion: string })[]> {
    const from = new Date(usageDay(now).getTime() - (Math.max(1, Math.floor(days)) - 1) * 86_400_000);
    const rows = await this.prisma.dmUsageDaily.groupBy({
      by: ['day', 'backend', 'modelVersion'],
      where: { day: { gte: from } },
      _sum: { calls: true, failures: true, inputTokens: true, estimatedCostUsd: true },
      orderBy: [{ day: 'desc' }, { backend: 'asc' }, { modelVersion: 'asc' }],
    });
    return rows.map((r) => ({
      day: r.day.toISOString().slice(0, 10),
      backend: r.backend,
      modelVersion: r.modelVersion,
      calls: r._sum.calls ?? 0,
      failures: r._sum.failures ?? 0,
      inputTokens: Number(r._sum.inputTokens ?? 0),
      estimatedCostUsd: Number(r._sum.estimatedCostUsd ?? 0),
    }));
  }
}
