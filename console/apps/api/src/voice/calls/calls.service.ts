// The one writer of a run's calls (E64.6, #1509; epic E64, #1503): `run_calls`, `run_call_turns`. The host binding of `VoicePort`
// (E64.10) calls it as the call's events arrive; the read routes (calls.controller.ts) read through `list` and `turns`.
//
// - The full number never reaches the database: `start` takes the E.164 number and keeps only `toMasked` and `toHash` (call-number.ts).
// - Every text is masked BEFORE the write (call-transcript-mask.ts): a turn, the summary and the reported values. There is no unmasked turn.
// - A call's cost is added to its run (`runs.cost_usd`, and `cost_known` flips to false for an unpriced part) in the same transaction as the
//   call's own counter, as the runner adds a model chunk's cost (saveMemoryRaw, src/runner/host/finish-run.ts). The Usage page's runs total
//   and the run's budget read that column. The AI usage ledger (`ai_usage_events`) is the platform's and is not written here: a call's
//   voice model is not called through the platform AI service.
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { callNumberHash, isE164, maskCallNumber } from './call-number';
import { maskAndClip } from './call-transcript-mask';
import { ANSWERED_STATUSES, CALL_LIMITS, CALL_OUTCOMES, CALL_SPEAKERS, CALL_STATUSES, type CallOutcome, type CallSpeaker, type CallStatus } from './calls.types';

/** The audit action of a Listen in start (E64.13, #1516): who (the actor), which call (the target), when. Never the access. */
export const CALL_LISTEN_AUDIT_ACTION = 'runs.call_listened';

/** What `start` needs. `to` is the E.164 number; it is hashed and masked, never stored. */
export interface StartCallInput {
  userId: string;
  runId: string;
  /** The run step that placed the call. */
  stepSeq: number;
  to: string;
  language: string;
  telephonyProvider: string;
  voiceModelProvider: string;
  engineProvider: string;
  voiceModel: string;
  /** The owner switched recording on for the call. */
  recorded?: boolean;
  startedAt?: Date;
}

export interface AppendTurnInput {
  speaker: CallSpeaker;
  /** Raw text: masked here before the write. */
  text: string;
  at?: Date;
  /**
   * The event's own sequence number, when the caller has one: a replayed event with a seq already written is ignored (the turn already
   * written is returned). Without it the next free seq is used.
   */
  seq?: number;
}

export interface SetStatusOptions {
  at?: Date;
  /** The owner joined the call (E64.12): from then on only `system` turns are kept. */
  joinedByOwner?: boolean;
}

export interface AddCostInput {
  /** USD to ADD to the call (and its run): a delta, at least 0. */
  usd: number;
  /** False when a part of the call could not be priced: the call's and the run's cost become lower bounds. Default true. */
  known?: boolean;
}

export interface EndCallInput {
  outcome: CallOutcome;
  at?: Date;
  /** Raw text: masked and clipped to 1000 characters. */
  summary?: string | null;
  /** Raw key/value pairs the agent reported: masked and clipped. */
  reported?: Record<string, string>;
  /** Default: from `answeredAt` to the end, less `holdSeconds`. */
  talkSeconds?: number;
  holdSeconds?: number;
  /**
   * The call's TOTAL cost, when the engine reports one at the end. Only what is above what `addCost` already added is added to the run, so
   * a total after deltas never counts twice. Never lowers the call's cost.
   */
  totalCostUsd?: number;
  costKnown?: boolean;
  joinedByOwner?: boolean;
}

/** A call as the read routes and the host see it. Never the number's hash. */
export interface CallView {
  id: string;
  runId: string;
  stepSeq: number;
  toMasked: string;
  language: string;
  status: CallStatus;
  outcome: CallOutcome | null;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  talkSeconds: number;
  holdSeconds: number;
  costUsd: number;
  costKnown: boolean;
  telephonyProvider: string;
  voiceModelProvider: string;
  engineProvider: string;
  voiceModel: string;
  summary: string | null;
  reported: Record<string, string>;
  joinedByOwner: boolean;
  recorded: boolean;
  turnCount: number;
}

export interface TurnView {
  seq: number;
  speaker: CallSpeaker;
  text: string;
  masked: number;
  at: string;
}

/** What `start` returns: the new call's id and the hash the unknown-outcome rule compares (E64.10). */
export interface StartedCall {
  id: string;
  toMasked: string;
  toHash: string;
}

/** The most turns one page of `turns` returns. */
export const TURNS_PAGE_MAX = 500;

type CallRow = Prisma.RunCallGetPayload<{ include: { _count: { select: { turns: true } } } }>;

function toView(c: CallRow): CallView {
  return {
    id: c.id,
    runId: c.runId,
    stepSeq: c.stepSeq,
    toMasked: c.toMasked,
    language: c.language,
    status: c.status as CallStatus,
    outcome: (c.outcome as CallOutcome | null) ?? null,
    startedAt: c.startedAt.toISOString(),
    answeredAt: c.answeredAt?.toISOString() ?? null,
    endedAt: c.endedAt?.toISOString() ?? null,
    talkSeconds: c.talkSeconds,
    holdSeconds: c.holdSeconds,
    costUsd: Number(c.costUsd),
    costKnown: c.costKnown,
    telephonyProvider: c.telephonyProvider,
    voiceModelProvider: c.voiceModelProvider,
    engineProvider: c.engineProvider,
    voiceModel: c.voiceModel,
    summary: c.summary,
    reported: (c.reported && typeof c.reported === 'object' && !Array.isArray(c.reported) ? c.reported : {}) as Record<string, string>,
    joinedByOwner: c.joinedByOwner,
    recorded: c.recorded,
    turnCount: c._count.turns,
  };
}

function usd(n: number, what: string): Prisma.Decimal {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new RangeError(`${what} must be a finite number of USD, at least 0`);
  return new Prisma.Decimal(n).toDecimalPlaces(6);
}

function seconds(n: number | undefined): number | undefined {
  return n === undefined ? undefined : Math.max(0, Math.round(Number.isFinite(n) ? n : 0));
}

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

/** The reported pairs, each key and value masked and clipped; at most 20 pairs, strings only. */
export function maskReported(reported: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!reported || typeof reported !== 'object') return out;
  for (const [k, v] of Object.entries(reported).slice(0, CALL_LIMITS.reportedEntries)) {
    if (typeof v !== 'string') continue;
    out[maskAndClip(k, CALL_LIMITS.reportedKey).text] = maskAndClip(v, CALL_LIMITS.reportedValue).text;
  }
  return out;
}

@Injectable()
export class CallsService {
  constructor(private readonly prisma: PrismaService) {}

  /** A new call of the user's run, `dialing`. Throws when the run is not the user's or the number is not E.164. */
  async start(input: StartCallInput): Promise<StartedCall> {
    if (!isE164(input.to)) throw new RangeError('not an E.164 number');
    const run = await this.prisma.forUser({ userId: input.userId }).run.findFirst({ where: { id: input.runId }, select: { id: true } });
    if (!run) throw new Error('run not found for this user');
    const toMasked = maskCallNumber(input.to);
    const toHash = callNumberHash(input.to);
    const call = await this.prisma.runCall.create({
      data: {
        runId: input.runId,
        userId: input.userId,
        stepSeq: input.stepSeq,
        toMasked,
        toHash,
        language: input.language.slice(0, 16),
        telephonyProvider: input.telephonyProvider.slice(0, 40),
        voiceModelProvider: input.voiceModelProvider.slice(0, 40),
        engineProvider: input.engineProvider.slice(0, 40),
        voiceModel: input.voiceModel.slice(0, 80),
        recorded: input.recorded ?? false,
        ...(input.startedAt ? { startedAt: input.startedAt } : {}),
      },
      select: { id: true },
    });
    return { id: call.id, toMasked, toHash };
  }

  /**
   * One call transcript turn, masked before it is written. Returns null (and writes nothing) for a person's turn after the owner joined:
   * the owner's own conversation is not captured (E64.12); a `system` turn is still kept.
   */
  async appendTurn(callId: string, input: AppendTurnInput): Promise<TurnView | null> {
    if (!(CALL_SPEAKERS as readonly string[]).includes(input.speaker)) throw new RangeError('unknown speaker');
    const call = await this.prisma.runCall.findUnique({ where: { id: callId }, select: { joinedByOwner: true } });
    if (!call) throw new Error('call not found');
    if (call.joinedByOwner && input.speaker !== 'system') return null;
    const { text, count } = maskAndClip(String(input.text ?? ''), CALL_LIMITS.turnText);
    const at = input.at ?? new Date();
    const view = (t: { seq: number; speaker: string; text: string; masked: number; at: Date }): TurnView => ({ seq: t.seq, speaker: t.speaker as CallSpeaker, text: t.text, masked: t.masked, at: t.at.toISOString() });
    if (input.seq !== undefined) {
      if (!Number.isInteger(input.seq) || input.seq < 1) throw new RangeError('seq must be a positive integer');
      try {
        return view(await this.prisma.runCallTurn.create({ data: { callId, seq: input.seq, speaker: input.speaker, text, masked: count, at } }));
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        const existing = await this.prisma.runCallTurn.findUnique({ where: { callId_seq: { callId, seq: input.seq } } });
        return existing ? view(existing) : null;
      }
    }
    for (let attempt = 0; ; attempt++) {
      const last = await this.prisma.runCallTurn.aggregate({ where: { callId }, _max: { seq: true } });
      try {
        return view(await this.prisma.runCallTurn.create({ data: { callId, seq: (last._max.seq ?? 0) + 1, speaker: input.speaker, text, masked: count, at } }));
      } catch (e) {
        if (!isUniqueViolation(e) || attempt >= 4) throw e;
      }
    }
  }

  /** Where the call is. The first answered-like status sets `answeredAt`. An ended call keeps `ended`. */
  async setStatus(callId: string, status: CallStatus, opts: SetStatusOptions = {}): Promise<void> {
    if (!(CALL_STATUSES as readonly string[]).includes(status)) throw new RangeError('unknown call status');
    const at = opts.at ?? new Date();
    await this.prisma.$transaction([
      this.prisma.runCall.updateMany({ where: { id: callId, endedAt: null }, data: { status, ...(opts.joinedByOwner ? { joinedByOwner: true } : {}) } }),
      ...(ANSWERED_STATUSES.has(status) ? [this.prisma.runCall.updateMany({ where: { id: callId, endedAt: null, answeredAt: null }, data: { answeredAt: at } })] : []),
    ]);
  }

  /** Adds `usd` to the call and to its run, in one transaction. A late cost after the end is still added. */
  async addCost(callId: string, input: AddCostInput): Promise<void> {
    const delta = usd(input.usd, 'usd');
    const known = input.known ?? true;
    if (delta.isZero() && known) return;
    await this.prisma.$transaction(async (tx) => {
      const call = await tx.runCall.findUnique({ where: { id: callId }, select: { runId: true, userId: true } });
      if (!call) throw new Error('call not found');
      await tx.runCall.update({ where: { id: callId }, data: { costUsd: { increment: delta }, ...(known ? {} : { costKnown: false }) } });
      // Only ever flips to false, as for a model call: one unpriced part makes the whole figure a lower bound.
      await tx.run.updateMany({ where: { id: call.runId, userId: call.userId }, data: { costUsd: { increment: delta }, ...(known ? {} : { costKnown: false }) } });
    });
  }

  /**
   * Ends the call: outcome, times, masked summary and reported values, and the rest of its cost added to the run, in one transaction.
   * Idempotent: a call that already ended is returned unchanged (a retried job ends it once).
   */
  async end(callId: string, input: EndCallInput): Promise<CallView> {
    if (!(CALL_OUTCOMES as readonly string[]).includes(input.outcome)) throw new RangeError('unknown call outcome');
    const total = input.totalCostUsd === undefined ? undefined : usd(input.totalCostUsd, 'totalCostUsd');
    const at = input.at ?? new Date();
    const hold = seconds(input.holdSeconds) ?? 0;
    const unknownCost = input.costKnown === false;
    const summary = input.summary == null ? null : maskAndClip(input.summary, CALL_LIMITS.summary).text;
    await this.prisma.$transaction(async (tx) => {
      // Claims the end: only one end writes, and the claimed row stays locked until the commit, so a concurrent `addCost` waits and the
      // cost read below is the call's last; the same money is never added twice.
      const claimed = await tx.runCall.updateMany({
        where: { id: callId, endedAt: null },
        data: { status: 'ended', outcome: input.outcome, endedAt: at, holdSeconds: hold, summary, reported: maskReported(input.reported), ...(input.joinedByOwner ? { joinedByOwner: true } : {}), ...(unknownCost ? { costKnown: false } : {}) },
      });
      if (claimed.count === 0) {
        if (!(await tx.runCall.findUnique({ where: { id: callId }, select: { id: true } }))) throw new Error('call not found');
        return;
      }
      const row = await tx.runCall.findUniqueOrThrow({ where: { id: callId }, select: { runId: true, userId: true, answeredAt: true, costUsd: true } });
      const talk = seconds(input.talkSeconds) ?? (row.answeredAt ? Math.max(0, Math.round((at.getTime() - row.answeredAt.getTime()) / 1000) - hold) : 0);
      const delta = total ? Prisma.Decimal.max(0, total.minus(row.costUsd)) : new Prisma.Decimal(0);
      await tx.runCall.update({ where: { id: callId }, data: { talkSeconds: talk, ...(delta.isZero() ? {} : { costUsd: { increment: delta } }) } });
      if (!delta.isZero() || unknownCost) {
        await tx.run.updateMany({
          where: { id: row.runId, userId: row.userId },
          data: { ...(delta.isZero() ? {} : { costUsd: { increment: delta } }), ...(unknownCost ? { costKnown: false } : {}) },
        });
      }
    });
    const call = await this.prisma.runCall.findUniqueOrThrow({ where: { id: callId }, include: { _count: { select: { turns: true } } } });
    return toView(call);
  }

  /** The calls of the user's run, oldest first; null when the run is not the user's. */
  async list(userId: string, runId: string): Promise<CallView[] | null> {
    const run = await this.prisma.forUser({ userId }).run.findFirst({ where: { id: runId }, select: { id: true } });
    if (!run) return null;
    const calls = await this.prisma.runCall.findMany({ where: { runId, userId }, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], include: { _count: { select: { turns: true } } } });
    return calls.map(toView);
  }

  /**
   * One page of a call's turns after `after` (0 for the first), in order; `run` null when the run is not the user's, `call` null when the
   * call is not one of the run's.
   */
  async turns(userId: string, runId: string, callId: string, after = 0, limit = TURNS_PAGE_MAX): Promise<{ found: 'run' | 'call' | 'ok'; items: TurnView[]; hasMore: boolean }> {
    const run = await this.prisma.forUser({ userId }).run.findFirst({ where: { id: runId }, select: { id: true } });
    if (!run) return { found: 'run', items: [], hasMore: false };
    const call = await this.prisma.runCall.findFirst({ where: { id: callId, runId, userId }, select: { id: true } });
    if (!call) return { found: 'call', items: [], hasMore: false };
    const take = Math.min(Math.max(1, limit), TURNS_PAGE_MAX);
    const rows = await this.prisma.runCallTurn.findMany({ where: { callId, seq: { gt: after } }, orderBy: { seq: 'asc' }, take: take + 1 });
    return {
      found: 'ok',
      items: rows.slice(0, take).map((t) => ({ seq: t.seq, speaker: t.speaker as CallSpeaker, text: t.text, masked: t.masked, at: t.at.toISOString() })),
      hasMore: rows.length > take,
    };
  }

  /** Listen in started (E64.13): the audit trail's row. The call's id and its run; never the access, the number or any audio. */
  async auditListen(userId: string, runId: string, callId: string): Promise<void> {
    await this.prisma.auditEvent.create({ data: { actorUserId: userId, action: CALL_LISTEN_AUDIT_ACTION, targetType: 'run_call', targetId: callId, meta: { runId } } });
  }
}
