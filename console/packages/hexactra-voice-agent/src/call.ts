// Placing a call under the run's rules (E64.5): Stop, Pause, the budgets and the lease first (`preflight`), then the intent step before the port
// is asked (E38.3: a job that dies during the call leaves a step that reads `unknown`, never a redial), the run page's activity while the call
// lasts, and the owner's Stop as the signal that hangs up. Shared support of the tool, not a tool. The call is placed once, never retried.
import { LEASE_LOST_TEXT } from '@marinoscar/hexactra-agent';
import type { CallBrief } from './brief';
import type { VoiceContext } from './context';
import { callTarget, numberKeyOf } from './gates/phone-number';
import { maskNumber } from './numbers';
import { isVoiceToolError, type VoicePort, type VoiceToolErrorCode } from './ports';

/** The span attributes the voice tool adds (closed, content-free names and values; the host keeps only the names it allows). */
export const VOICE_SPAN_ATTRS = { outcome: 'hexactra.voice.outcome', language: 'hexactra.voice.language' } as const;

/** What placing the call came to. `raw` is the port's answer, not yet cleaned. */
export type PlaceOutcome =
  /** Stop, Pause, a spent budget or a lost lease before anything was sent: the text the model reads. */
  | { kind: 'refused'; text: string }
  /** The port said it dialled nothing. */
  | { kind: 'not_placed'; code: VoiceToolErrorCode; intent: number }
  /** The port threw after the call may have been dialled, and the owner did not press Stop: the outcome is not known. */
  | { kind: 'unknown'; intent: number }
  /** The owner's Stop cut the call (the port threw while Stop was pressed). */
  | { kind: 'stopped'; intent: number }
  | { kind: 'answered'; raw: unknown; intent: number };

/** How long the run page says a call may take: the brief's longest call, and a minute to dial and hang up. */
export const callTimeoutMs = (brief: CallBrief): number => (brief.limits.maxMinutes + 1) * 60_000;

export async function placeCall(ctx: VoiceContext, port: VoicePort, brief: CallBrief, args: Record<string, unknown>): Promise<PlaceOutcome> {
  const refused = await ctx.preflight();
  if (refused) return { kind: 'refused', text: refused };
  // The intent holds the number's key and its masked form, never the number (E64.24).
  const intent = await ctx.openIntent('phone_call', args, callTarget(numberKeyOf(ctx.ext.voice, brief.to)), `call ${maskNumber(brief.to)}`);
  if (intent === null) return { kind: 'refused', text: LEASE_LOST_TEXT };
  ctx.ports.telemetry.toolAttributes({ [VOICE_SPAN_ATTRS.language]: brief.language });
  await ctx.setActivity('acting', { action: { type: 'phone_call' }, timeoutMs: callTimeoutMs(brief) });
  try {
    const raw = await port.placeCall(brief, ctx.ports.control.abortSignal);
    return { kind: 'answered', raw, intent };
  } catch (e) {
    if (isVoiceToolError(e)) return { kind: 'not_placed', code: e.code, intent };
    if (ctx.ports.control.requested) return { kind: 'stopped', intent };
    return { kind: 'unknown', intent };
  } finally {
    await ctx.setActivity('thinking');
  }
}

/** The kind of secret `text` holds, or null: the host's brief check (`VoiceExt.secretIn`), else the run's mask. Never the text. */
export function secretKindIn(ctx: VoiceContext, text: string): string | null {
  const check = ctx.ext.voice?.secretIn;
  if (check) return check(text);
  return ctx.ports.policy.mask(text) !== text ? 'secret' : null;
}

/** The first entry of a brief that holds a secret: where it is (`the goal`, `fact 3`) and its kind; null when the call may be placed. */
export function briefSecret(ctx: VoiceContext, goal: string, facts: readonly string[]): { where: string; kind: string } | null {
  const entries = [{ where: 'the goal', text: goal }, ...facts.map((text, i) => ({ where: `fact ${i + 1}`, text }))];
  for (const { where, text } of entries) {
    const kind = secretKindIn(ctx, text);
    if (kind) return { where, kind };
  }
  return null;
}
