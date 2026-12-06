// The owner's opt-in masked round record (E62.3, #1398): the host's binding of the harness's `RoundStatePort` to `dm_round_states`.
// Bound only when the owner switched "Help improve the agent" on (`decisionModel.captureRounds`), or, for an isolated benchmark trial,
// when its benchmark asked for it; otherwise nothing is constructed and the loop calls nothing (the run is byte-identical).
//
// What is kept (console docs/runs.md, "The masked round record"): the mark list as the round's input listed it (the browser toolset
// leaves a field's text out: it can be its value), the address without its query, the plan item in progress and the tier, each passed
// through the trace's pattern table (`maskSensitive`) here, before it is stored. Never a screenshot, a typed value, a secret or a
// field's value. A write that fails is logged once and never changes the run.
import type { Logger } from '@nestjs/common';
import type { RoundStatePort, RoundStateRecord } from '@marinoscar/hexactra-agent/ports';

import { captureRoundsFor } from '../../decision-model/capture.settings';
import type { PrismaService } from '../../prisma/prisma.service';
import { maskSensitive } from '../../tasks/mask';
import { benchmarkCapturesRounds, benchmarkIsolated, type LimitedRun } from './run-limits';

/** Column limits of `dm_round_states`. */
const MAX_URL = 2000;
const MAX_PLAN_ITEM = 300;
/** A round's mark list is at most 120 marks of a few hundred characters each; cut to fit one spreadsheet cell (32,767) of the dataset. */
const MAX_MARKS = 32_000;

const masked = (s: string | null | undefined, max: number): string | null => (s ? maskSensitive(s).text.slice(0, max) : null);

/** The row a round becomes: masked and cut to the columns. Pure. */
export function roundStateRow(r: RoundStateRecord): { round: number; seq: number; tier: string; url: string | null; planItemId: string | null; planItem: string | null; marks: string | null; shown: boolean } {
  return {
    round: r.round,
    seq: r.seq,
    tier: r.tier.slice(0, 16),
    url: masked(r.view?.url, MAX_URL),
    planItemId: r.planItem ? r.planItem.id.slice(0, 8) : null,
    planItem: masked(r.planItem?.text, MAX_PLAN_ITEM),
    marks: masked(r.view?.marks, MAX_MARKS),
    shown: r.view ? r.view.shown : false,
  };
}

/** Whether this run keeps a round record: an isolated benchmark trial only when its benchmark asked; any other run when its owner did. */
export async function capturesRounds(d: { prisma: PrismaService }, userId: string, run: Pick<LimitedRun, 'trigger' | 'context'>): Promise<boolean> {
  if (benchmarkIsolated(run)) return benchmarkCapturesRounds(run);
  return captureRoundsFor(d.prisma, userId);
}

/** The port for a run, or undefined (and then nothing is recorded or called). */
export async function roundStatesPortFor(d: { prisma: PrismaService; log: Logger }, userId: string, run: Pick<LimitedRun, 'trigger' | 'context'> & { id: string }): Promise<RoundStatePort | undefined> {
  if (!(await capturesRounds(d, userId, run))) return undefined;
  let warned = false;
  return {
    async record(r) {
      const row = roundStateRow(r);
      try {
        // A round the run repeats after a crash (its counter restored from the last checkpoint) replaces the earlier row.
        await d.prisma.forUser({ userId }).dmRoundState.upsert({
          where: { runId_round: { runId: run.id, round: row.round } },
          create: { runId: run.id, userId, ...row },
          update: { ...row, createdAt: new Date() },
        });
      } catch (e) {
        if (!warned) d.log.warn(`round record not kept for a run: ${e instanceof Error ? e.name : 'error'}`);
        warned = true;
      }
    },
  };
}
