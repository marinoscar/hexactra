// How fast each model answered in the owner's recent runs (E58.27, #1278): the policy editor warns when a tier's model averaged more than
// 8 s per call ("runs with this policy will feel slow"). Read from the runs' own measurements (`runs.model_time`, and for an older run that
// used one model its totals); numbers only, never a prompt or an answer.
import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { modelTimes, SLOW_MODEL_MS } from '../tasks/run-timing';

/** How far back, and how many runs, the speed is read from. */
export const MODEL_SPEED_DAYS = 30;
export const MODEL_SPEED_RUNS = 200;

export interface ModelSpeed {
  model: string;
  calls: number;
  runs: number;
  avgMs: number;
  slow: boolean;
  /** E59.6 (#1297): of those runs, how many finished (succeeded or failed), and how many succeeded. */
  finished: number;
  succeeded: number;
  /** succeeded / finished, rounded to 2 places; null when none finished. */
  successRate: number | null;
}

@Injectable()
export class ModelSpeedService {
  constructor(private readonly prisma: PrismaService) {}

  /** Per model, slowest first, over the caller's runs of the last 30 days (at most 200, newest first) that measured their calls. */
  async recent(userId: string, now = new Date()): Promise<{ thresholdMs: number; days: number; models: ModelSpeed[] }> {
    const since = new Date(now.getTime() - MODEL_SPEED_DAYS * 86_400_000);
    const runs = await this.prisma.forUser({ userId }).run.findMany({
      where: { createdAt: { gte: since }, modelMs: { gt: 0 } },
      orderBy: { createdAt: 'desc' },
      take: MODEL_SPEED_RUNS,
      select: { modelMs: true, modelCalls: true, models: true, modelTime: true, status: true },
    });
    const by = new Map<string, { calls: number; ms: number; runs: number; finished: number; succeeded: number }>();
    for (const r of runs) {
      for (const m of modelTimes(r)) {
        const e = by.get(m.model) ?? { calls: 0, ms: 0, runs: 0, finished: 0, succeeded: 0 };
        e.calls += m.calls;
        e.ms += m.avgMs * m.calls;
        e.runs += 1;
        if (r.status === 'succeeded' || r.status === 'failed') e.finished += 1;
        if (r.status === 'succeeded') e.succeeded += 1;
        by.set(m.model, e);
      }
    }
    const models = [...by.entries()]
      .map(([model, e]) => ({
        model,
        calls: e.calls,
        runs: e.runs,
        avgMs: Math.round(e.ms / e.calls),
        slow: e.ms / e.calls > SLOW_MODEL_MS,
        finished: e.finished,
        succeeded: e.succeeded,
        successRate: e.finished > 0 ? Math.round((e.succeeded / e.finished) * 100) / 100 : null,
      }))
      .sort((a, b) => b.avgMs - a.avgMs || a.model.localeCompare(b.model));
    return { thresholdMs: SLOW_MODEL_MS, days: MODEL_SPEED_DAYS, models };
  }
}
