// SPIKE (E64.3, #1506). Timing statistics and the cost estimate, from a call's events. Pure.
import type { SpikeEvent } from './events.ts';

export interface Summary {
  count: number;
  medianMs: number | null;
  worstMs: number | null;
  p90Ms: number | null;
}

export function summarize(values: readonly number[]): Summary {
  if (values.length === 0) return { count: 0, medianMs: null, worstMs: null, p90Ms: null };
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  const p90 = s[Math.min(s.length - 1, Math.ceil(0.9 * s.length) - 1)]!;
  return { count: s.length, medianMs: median, worstMs: s[s.length - 1]!, p90Ms: p90 };
}

/**
 * Delay per turn: from the other party stopping to the agent's voice starting. A stop followed by another stop before the agent
 * speaks counts from the LAST stop (the other party went on talking). An agent start with no stop before it (the greeting, or the
 * agent talking over a menu) is not a turn.
 */
export function turnDelays(events: readonly SpikeEvent[]): number[] {
  const out: number[] = [];
  let lastStop: number | null = null;
  for (const e of events) {
    if (e.type === 'other_stopped') lastStop = e.t;
    else if (e.type === 'agent_started') {
      if (lastStop !== null) out.push(e.t - lastStop);
      lastStop = null;
    }
  }
  return out;
}

/** Stop latency: from the outside stop signal to the phone leg leaving the room. Null when the call was not stopped. */
export function stopLatency(events: readonly SpikeEvent[]): number | null {
  const sig = events.find((e) => e.type === 'stop_signal');
  if (!sig) return null;
  const gone = events.find((e) => e.type === 'leg_gone' && e.t >= sig.t);
  return gone ? gone.t - sig.t : null;
}

/** Seconds from the answer to the hang-up (or the last event). */
export function talkSeconds(events: readonly SpikeEvent[]): number {
  const a = events.find((e) => e.type === 'answered');
  if (!a || events.length === 0) return 0;
  const end = events.findLast((e) => e.type === 'hangup' || e.type === 'leg_gone') ?? events[events.length - 1]!;
  return Math.max(0, (end.t - a.t) / 1000);
}

/** USD per minute; `null` is unknown (never guessed). */
export interface Prices {
  telnyxPerMinute: number | null;
  livekitPerMinute: number | null;
  voiceModelPerMinute: number | null;
}

/**
 * Prices from `SPIKE_PRICE_TELNYX_PER_MIN`, `SPIKE_PRICE_LIVEKIT_PER_MIN`, `SPIKE_PRICE_VOICE_PER_MIN`. The spike ships no price of
 * its own: the estimate is only as good as what the owner reads off the providers' pages, and question 5 is answered from the
 * providers' usage reports, never from this estimate.
 */
export function pricesFromEnv(env: NodeJS.ProcessEnv): Prices {
  const n = (k: string): number | null => {
    const v = env[k];
    if (v === undefined || v.trim() === '') return null;
    const x = Number(v);
    return Number.isFinite(x) && x >= 0 ? x : null;
  };
  return {
    telnyxPerMinute: n('SPIKE_PRICE_TELNYX_PER_MIN'),
    livekitPerMinute: n('SPIKE_PRICE_LIVEKIT_PER_MIN'),
    voiceModelPerMinute: n('SPIKE_PRICE_VOICE_PER_MIN'),
  };
}

export interface CostEstimate {
  minutes: number;
  totalUsd: number | null;
  parts: Record<keyof Prices, number | null>;
}

/** Billed minutes are rounded up per call for telephony (Telnyx bills per minute or per second by plan: the owner checks). */
export function estimateCost(seconds: number, prices: Prices): CostEstimate {
  const minutes = seconds / 60;
  const parts = {
    telnyxPerMinute: prices.telnyxPerMinute === null ? null : round(prices.telnyxPerMinute * Math.ceil(minutes || 0)),
    livekitPerMinute: prices.livekitPerMinute === null ? null : round(prices.livekitPerMinute * minutes),
    voiceModelPerMinute: prices.voiceModelPerMinute === null ? null : round(prices.voiceModelPerMinute * minutes),
  };
  const vals = Object.values(parts);
  const totalUsd = vals.some((v) => v === null) ? null : round(vals.reduce((a, b) => a! + b!, 0)!);
  return { minutes: round(minutes), totalUsd, parts };
}

function round(x: number): number {
  return Math.round(x * 10000) / 10000;
}
