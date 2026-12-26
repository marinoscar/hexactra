// phone_call (E64.5, epic E64 #1503): place one phone call for the owner through the host's VoicePort. The whole call is one tool call: it goes
// through `executeTool` (Stop, Pause, the phone number gate, the span) and is commit-class, so its step is written as an intent before the port
// is asked and a call whose outcome is not known is never placed again in the run. The brief is the model's goal and facts plus the host's
// instructions, limits and defaults; what the other party said comes back as data between fixed lines.
import { z } from 'zod';

import { defineRunnerTool, digest, type UnknownStep } from '@marinoscar/hexactra-agent';
import { buildBrief, BRIEF_CAPS, CALL_LANGUAGES } from '../brief';
import { briefSecret, placeCall, VOICE_SPAN_ATTRS } from '../call';
import type { VoiceContext } from '../context';
import { callTarget, numberKeyOf, numberRefusalText, PHONE_NUMBER_GATE, type PhoneNumberDecision, type PhoneNumberRequest } from '../gates/phone-number';
import { maskNumber, toE164 } from '../numbers';
import { briefSecretName, briefSecretText, CALL_SENTENCES, cleanResult, formatCall, type CallOutcome } from '../results';
import type { VoiceToolErrorCode } from '../ports';

export { VOICE_SPAN_ATTRS };

const parameters = z.object({
  to: z.string().min(3).max(40).describe('The number to call, as the owner gave it or as contacts_search shows it (a United States number)'),
  goal: z.string().min(1).max(BRIEF_CAPS.goal).describe('What the call must achieve, what you may accept and the limits (amounts, dates, what to refuse). Do not ask the caller to say it is an AI or an assistant unless the owner asked for that; it answers honestly when asked'),
  facts: z.array(z.string().min(1).max(BRIEF_CAPS.fact)).max(BRIEF_CAPS.facts).nullable().describe("Facts the call may need, one per entry. The voice agent knows nothing else, so include what the other party will ask for to find the owner or call back: the name, phone number, address, email, and any order, estimate or account reference you have. Never a password, a code, a card or bank account number"),
  language: z.enum(CALL_LANGUAGES).nullable().describe("The call's language: en or es. Null: the language of the owner's goal, else the owner's default"),
});

/** Calls in progress, by run context: one at a time. */
const inCall = new WeakSet<object>();

/** Outcomes the step records as a call that did its job (the line was reached, or nobody answered): the rest are failed steps. */
const OK_OUTCOMES: ReadonlySet<CallOutcome> = new Set(['completed', 'no_answer', 'busy', 'voicemail', 'transferred']);

const notPlacedText = (code: VoiceToolErrorCode): string => (code === 'NOT_CONFIGURED' ? CALL_SENTENCES.notConfigured : code === 'LIMIT_REACHED' ? CALL_SENTENCES.limit : CALL_SENTENCES.unavailable);

/**
 * After an unknown outcome: no call to that number again in this run (the gate refuses it), as a step found in `intent` by the next job.
 * Remembered by the number's key and shown masked: the run's memory never holds the number (E64.24).
 */
function rememberUnknown(ctx: VoiceContext, to: string): void {
  const entry: UnknownStep = { seq: ctx.state.stepCount + 1, what: `call ${maskNumber(to)}`, ...callTarget(numberKeyOf(ctx.ext.voice, to)) };
  ctx.memory.unknownSteps = [...(ctx.memory.unknownSteps ?? []), entry].slice(-20);
}

export const phoneCall = defineRunnerTool({
  name: 'phone_call',
  group: 'phone',
  family: 'phone',
  description:
    'Place a phone call for the owner, to a number they gave or a contact they named. A voice agent talks to the person or the phone menu under your goal and facts, then reports how the call ended, what the other party said and what they reported. Put everything the call may need, and its limits, in the goal before you call. One call at a time.',
  parameters,
  commits: true,
  available: (ctx: VoiceContext) => ctx.ext.voice?.enabled === true && ctx.ext.voice.port != null,
  gated: {
    [PHONE_NUMBER_GATE]: (_ctx: VoiceContext, { to }): PhoneNumberRequest => ({ to }),
  },
  async execute(ctx: VoiceContext, { to, goal, facts, language }, decision) {
    const started = Date.now();
    const voice = ctx.ext.voice;
    const e164 = (decision[PHONE_NUMBER_GATE] as PhoneNumberDecision | undefined)?.to ?? toE164(to);
    // What the step stores: the number masked (E64.24, #1576). The full number is used only in memory, for the call itself.
    const shown = e164 ? maskNumber(e164) : null;
    const args: Record<string, unknown> = { to: shown, language: language ?? voice?.defaults.language ?? null, goal: ctx.ports.policy.mask(goal), facts: facts?.length ?? 0 };
    const port = voice?.port;
    if (!voice || !port || !voice.enabled) {
      await ctx.record('action', 'phone_call', args, false, 'no call placed (NOT_CONFIGURED)', started);
      return CALL_SENTENCES.notConfigured;
    }
    if (!e164) return numberRefusalText('not_a_number');
    if (inCall.has(ctx)) return CALL_SENTENCES.oneAtATime;
    // A brief never holds a secret's value.
    const secret = briefSecret(ctx, goal, facts ?? []);
    if (secret) {
      await ctx.record('action', 'phone_call', args, false, `refused: ${secret.where} looks like it holds ${briefSecretName(secret.kind)}`, started);
      return briefSecretText(secret);
    }
    const brief = buildBrief(voice, { to: e164, goal, facts: facts ?? [], language, ownerGoal: ctx.run.goal });
    if (!brief) {
      await ctx.record('action', 'phone_call', args, false, 'refused: the call brief is not valid', started);
      return CALL_SENTENCES.badBrief;
    }
    args.language = brief.language;
    inCall.add(ctx);
    let out;
    try {
      out = await placeCall(ctx, port, brief, args);
    } finally {
      inCall.delete(ctx);
    }
    const span = (outcome: string) => ctx.ports.telemetry.toolAttributes({ [VOICE_SPAN_ATTRS.outcome]: outcome });
    switch (out.kind) {
      case 'refused':
        return out.text;
      case 'not_placed':
        span(out.code.toLowerCase());
        await ctx.record('action', 'phone_call', args, false, `no call placed (${out.code})`, started, undefined, undefined, out.intent);
        return notPlacedText(out.code);
      case 'stopped':
        ctx.state.stop = 'cancel';
        span('stopped');
        await ctx.record('action', 'phone_call', args, false, `Stopped by the owner during the call to ${shown}; the call was hung up.`, started, undefined, undefined, out.intent);
        return formatCall({ callId: 'unknown', outcome: 'stopped', summary: '', reported: {}, durationS: 0, transcriptExcerpt: '' }, shown ?? '', brief.voicemail);
      case 'unknown':
        rememberUnknown(ctx, e164);
        span('unknown');
        await ctx.record('action', 'phone_call', args, false, `the outcome of the call to ${shown} is not known`, started, undefined, undefined, out.intent);
        return CALL_SENTENCES.unknown;
      case 'answered':
        break;
    }
    const result = cleanResult(out.raw, (t) => ctx.ports.policy.mask(t));
    // The model reads the masked number too: a result a capture or a chat keeps holds no number the step would not.
    const text = formatCall(result, shown ?? '', brief.voicemail);
    span(result.outcome);
    if (result.outcome === 'unknown') {
      rememberUnknown(ctx, e164);
      await ctx.record('action', 'phone_call', args, false, `the outcome of the call to ${shown} is not known`, started, undefined, { contentHash: digest(text) }, out.intent);
      return text;
    }
    if (result.outcome === 'stopped' || ctx.ports.control.requested) ctx.state.stop = 'cancel';
    const recorded = { ...args, outcome: result.outcome, durationS: Math.round(result.durationS), ...(result.callId !== 'unknown' ? { callId: result.callId } : {}) };
    // A failed call says why in its step (#1595): the console's fixed sentence for the worker's closed code.
    const why = result.failure ? `. ${result.failure}` : '';
    await ctx.record('action', 'phone_call', recorded, OK_OUTCOMES.has(result.outcome), `called ${shown}: ${result.outcome} (${Math.round(result.durationS)} s)${why}`, started, undefined, { contentHash: digest(text) }, out.intent);
    return text;
  },
});
