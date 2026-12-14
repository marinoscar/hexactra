// SPIKE (E64.3, #1506). What the CLI prints for one call. Pure: a string from the record, so a test can read it.
import { maskNumber, type SpikeBrief } from './brief.ts';
import type { CallRecord } from './measure.ts';
import { estimateCost, stopLatency, summarize, talkSeconds, turnDelays, type Prices } from './stats.ts';

const ms = (x: number | null) => (x === null ? 'n/a' : `${Math.round(x)} ms`);
const usd = (x: number | null) => (x === null ? 'unknown' : `$${x.toFixed(4)}`);

export function formatCall(brief: SpikeBrief, call: CallRecord, prices: Prices): string {
  const t0 = call.events[0]?.t ?? 0;
  const lines: string[] = [];
  lines.push(`call to ${maskNumber(brief.to)} · language ${brief.language} · outcome ${call.outcome}`);
  lines.push('', 'transcript:');
  for (const e of call.events) {
    const at = `+${((e.t - t0) / 1000).toFixed(1)}s`.padStart(8);
    if (e.type === 'turn') lines.push(`${at}  ${e.speaker === 'agent' ? 'AGENT' : 'OTHER'}: ${e.text}`);
    else if (e.type === 'tool') lines.push(`${at}  [${e.name} ${JSON.stringify(e.args)}]`);
    else if (e.type === 'failed') lines.push(`${at}  <failed ${e.code}>`);
    else if (e.type === 'hangup') lines.push(`${at}  <hangup by ${e.by}>`);
    else if (e.type === 'dialing' || e.type === 'answered' || e.type === 'stop_signal' || e.type === 'leg_gone') lines.push(`${at}  <${e.type}>`);
  }
  const turns = summarize(turnDelays(call.events));
  const secs = talkSeconds(call.events);
  const cost = estimateCost(secs, prices);
  lines.push('', 'timings:');
  lines.push(`  delay per turn: median ${ms(turns.medianMs)}, worst ${ms(turns.worstMs)}, p90 ${ms(turns.p90Ms)} over ${turns.count} turns`);
  const answered = call.events.find((e) => e.type === 'answered');
  const dialing = call.events.find((e) => e.type === 'dialing');
  if (answered && dialing) lines.push(`  dial to answer: ${ms(answered.t - dialing.t)}`);
  lines.push(`  stop latency (signal to phone leg gone): ${ms(stopLatency(call.events))}`);
  lines.push(`  connected: ${secs.toFixed(1)} s`);
  lines.push('', "cost estimate (from SPIKE_PRICE_* only; question 5 is answered from the providers' usage reports):");
  lines.push(
    `  telephony ${usd(cost.parts.telnyxPerMinute)} · LiveKit ${usd(cost.parts.livekitPerMinute)} · voice model ${usd(cost.parts.voiceModelPerMinute)} · total ${usd(cost.totalUsd)}`,
  );
  return lines.join('\n');
}
