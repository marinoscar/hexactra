// SPIKE (E64.3, #1506). The measurement plans for questions 3, 4, 6 and 8, and the pure summaries of their calls. The owner runs
// them (README, "Questions 3–8"); nothing here is a result until the owner's real calls produce one.
import type { MeasureKind } from './brief.ts';
import type { SpikeEvent, SpikeOutcome } from './events.ts';
import { stopLatency, summarize, type Summary } from './stats.ts';

export interface MeasurePlan {
  kind: MeasureKind;
  question: number;
  /** How many calls, placed one after the other (never at the same time). */
  calls: number;
  /** Seconds between calls. */
  pauseS: number;
  /** Send the outside stop signal this many seconds after the answer (question 8 only). */
  stopAfterS: number | null;
  /** What the owner notes by hand (the spike cannot see it). */
  ownerNotes: string[];
}

export function planFor(kind: MeasureKind, count: number | null, stopAfterS: number): MeasurePlan {
  switch (kind) {
    case 'menu':
      return {
        kind, question: 3, calls: count ?? 1, pauseS: 0, stopAfterS: null,
        ownerNotes: ['Did the call reach the person after the hold (yes/no)?', 'Anything the agent said during the 3-minute hold (the transcript shows it).'],
      };
    case 'dtmf':
      return { kind, question: 4, calls: count ?? 20, pauseS: 10, stopAfterS: null, ownerNotes: ['On the test line, which digits arrived (the Telnyx call log shows received DTMF).'] };
    case 'spam':
      return {
        kind, question: 6, calls: count ?? 5, pauseS: 60, stopAfterS: null,
        ownerNotes: ['The caller label shown on each handset and carrier (none, "Spam Risk", "Scam Likely", a name).'],
      };
    case 'stop':
      return { kind, question: 8, calls: count ?? 10, pauseS: 10, stopAfterS, ownerNotes: ['With a stopwatch on the handset, roughly when the line went dead (sanity check only).'] };
  }
}

export interface CallRecord {
  events: SpikeEvent[];
  outcome: SpikeOutcome;
}

/** Question 3: did the agent press two choices, and did it speak while on hold (after the last keypad tone, before a person spoke)? */
export function summarizeMenu(call: CallRecord, holdStartedAfterLastDtmf = true): { dtmfSent: number; agentTurnsAfterLastDtmf: number; outcome: SpikeOutcome } {
  const dtmf = call.events.filter((e) => e.type === 'tool' && e.name === 'send_dtmf');
  const lastDtmf = dtmf.at(-1)?.t ?? null;
  const agentAfter = lastDtmf === null || !holdStartedAfterLastDtmf
    ? 0
    : call.events.filter((e) => e.type === 'turn' && e.speaker === 'agent' && e.t > lastDtmf).length;
  return { dtmfSent: dtmf.length, agentTurnsAfterLastDtmf: agentAfter, outcome: call.outcome };
}

/** Question 4: a call is a miss when it was answered and no `send_dtmf` ran. Unanswered calls are not counted at all. */
export function summarizeDtmf(calls: readonly CallRecord[]): { answered: number; misses: number; withDtmf: number } {
  let answered = 0;
  let withDtmf = 0;
  for (const c of calls) {
    if (!c.events.some((e) => e.type === 'answered')) continue;
    answered++;
    if (c.events.some((e) => e.type === 'tool' && e.name === 'send_dtmf')) withDtmf++;
  }
  return { answered, misses: answered - withDtmf, withDtmf };
}

/** Question 8: stop latency over the calls that were stopped. */
export function summarizeStop(calls: readonly CallRecord[]): Summary {
  return summarize(calls.map((c) => stopLatency(c.events)).filter((x): x is number => x !== null));
}
