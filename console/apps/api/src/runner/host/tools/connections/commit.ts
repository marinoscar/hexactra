// A connection call that changes something (E39.7): send, create, append, upload. Shared by the gated tools; the gate has already decided.
// In this order: Stop and the budgets (`preflight`), the intent step (a job that dies between the send and its result leaves evidence, and
// the next job never repeats the call blindly, E38.3), the call, then the step with the outcome, and the owner's approval is spent.
import { allowedByRule } from '@marinoscar/hexactra-browser-agent/gates';
import { clearUnknown, STOPPED_TEXT, type SavedApproval } from '@marinoscar/hexactra-agent';
import type { CapabilityError } from '../../../../connections/capabilities';
import type { HostContext } from '../../context';
import { callConnection, errorText, intentTarget, type Cap, LEASE_LOST_TEXT, noteCall, openCallIntent, outcomeUnknown, recordStep, type ConnectionDecision } from './support';
import type { Capability } from '../../../../connections/connections.constants';
import { forgetSheetReads } from './created-files';

export interface WriteSpec<S extends keyof Cap, T> {
  tool: string;
  service: S;
  decision: ConnectionDecision;
  capability: Capability;
  /** The step's arguments: recipients and subject, names and sizes; never a body or a file's content. */
  stepArgs: Record<string, unknown>;
  /** What the intent names, in the words the model reads if the outcome is lost: "send an email from Work to 1 recipient (subject: X)". */
  what: string;
  /** What to check before doing it again when the outcome is unknown (`mail_search` of the Sent folder, a calendar list). */
  check: string;
  call: (cap: Cap[S]) => Promise<T>;
  /** The step's summary and the model's text for a carried-out call. */
  done: (value: T) => { summary: string; text: string; ambiguous?: boolean };
  /**
   * E57.20: a call that runs long (a file's upload). Its own signal (the owner's Stop and a deadline) and activity time; the owner's
   * Stop then ends the run here, with the step recorded. Left out: the owner's Stop and a minute.
   */
  long?: { signal: AbortSignal; activityMs: number };
  /** Whether a failure may have happened after all (default: the provider could not be reached or failed in the middle). */
  unknown?: (e: CapabilityError) => boolean;
  /** The outcome as a closed word, for the tool's span: `done`, `unknown`, `stopped` or the error code. */
  outcome?: (outcome: string) => void;
}

/**
 * A call whose outcome is not known: this tool on this connection is not done again on its own in this run (E38.3), as after a crash.
 * The gate asks the owner before the next such call (E58.6), and the owner's approval of the lost call is spent.
 */
export function rememberUnknown(ctx: HostContext, tool: string, connectionId: string, what: string): void {
  const target = intentTarget(tool, connectionId);
  ctx.memory.unknownSteps = [...(ctx.memory.unknownSteps ?? []), { seq: ctx.state.seq, what, category: target.category, label: target.label, host: target.host }].slice(-20);
  (ctx.memory.connections ??= {}).approved = null;
}

/** Spends the owner's approval of a call that was carried out: the confirmed step, or the saved approval's use. */
export async function settle(ctx: HostContext, decision: ConnectionDecision, tool: string, seqBefore: number): Promise<void> {
  // Switched on (E58.6): no approval to spend and no owner confirmation to record; the step is the audit record.
  if (decision.via === 'on') return;
  if (decision.via === 'rule' && decision.rule) {
    await allowedByRule(ctx as never, decision.rule as SavedApproval, seqBefore, tool);
    return;
  }
  const mem = (ctx.memory.connections ??= {});
  mem.approved = null;
  // The owner approved doing it again after an unknown outcome, and it was done: the target is known again (E58.6).
  if (decision.via === 'approved' && decision.request.connection) clearUnknown(ctx.memory as never, intentTarget(tool, decision.request.connection.id));
  if (ctx.state.seq !== seqBefore) await ctx.ports.store.appendConfirmedAction({ seq: ctx.state.seq, prompt: decision.prompt ?? `${tool} with ${decision.request.connection?.label ?? 'a connection'}`, action: tool, at: new Date() });
}

export async function commitCall<S extends keyof Cap, T>(ctx: HostContext, spec: WriteSpec<S, T>): Promise<string> {
  const { request } = spec.decision;
  const conn = request.connection!;
  const refused = await ctx.preflight();
  if (refused) return refused;
  const started = Date.now();
  await ctx.setActivity('acting', { action: { type: spec.tool }, timeoutMs: spec.long?.activityMs ?? 60_000 });
  const seqBefore = ctx.state.seq;
  const intent = await openCallIntent(ctx, spec.tool, conn.id, spec.stepArgs, `${spec.what}; before anything else, ${spec.check}`);
  if (intent === null) return LEASE_LOST_TEXT;
  noteCall(ctx, conn.provider, spec.capability, 'write');
  // E58.23: a write may change a sheet the run read: a read after it is a read again, whatever the outcome.
  forgetSheetReads(ctx);
  try {
    let called;
    try {
      called = await callConnection(ctx, conn, spec.service, spec.call, spec.long?.signal);
    } catch (e) {
      // Not a typed failure: the call may or may not have gone out. Recorded, never retried blindly.
      spec.outcome?.('unknown');
      await recordStep(ctx, spec.tool, started, spec.stepArgs, false, `failed unexpectedly: ${e instanceof Error ? e.name : 'error'}; the outcome is not known`, { intent });
      rememberUnknown(ctx, spec.tool, conn.id, spec.what);
      return `The call failed unexpectedly and it may or may not have happened. Do not repeat it blindly: ${spec.check} first.`;
    }
    if (called.ok) {
      const done = spec.done(called.value);
      spec.outcome?.('done');
      await recordStep(ctx, spec.tool, started, spec.stepArgs, true, done.summary, { intent });
      await settle(ctx, spec.decision, spec.tool, seqBefore);
      return done.text;
    }
    const unknown = (spec.unknown ?? outcomeUnknown)(called.error);
    if (spec.long && ctx.ports.control.requested) {
      // The owner's Stop during a long call: the step says what became of it, and the run stops here.
      spec.outcome?.(unknown ? 'unknown' : 'stopped');
      await recordStep(ctx, spec.tool, started, spec.stepArgs, false, unknown ? 'Stopped by the owner while this was running; the outcome is not known.' : 'Stopped by the owner while this was running; it was cancelled and nothing was saved.', { intent });
      if (unknown) rememberUnknown(ctx, spec.tool, conn.id, spec.what);
      else (ctx.memory.connections ??= {}).approved = null;
      ctx.state.stop = 'cancel';
      return STOPPED_TEXT;
    }
    if (unknown) {
      // The provider could not be reached or failed in the middle: the owner's approval is spent, the call is not repeated.
      spec.outcome?.('unknown');
      await recordStep(ctx, spec.tool, started, spec.stepArgs, false, `${errorText(called.error, conn.label, conn.provider)} The outcome is not known.`, { intent });
      rememberUnknown(ctx, spec.tool, conn.id, spec.what);
      return `${called.text} It may or may not have happened. Do not repeat it blindly: ${spec.check} first, and if you cannot tell, ask the owner.`;
    }
    // A failure that certainly did nothing (the account, the permission, the arguments): the approval stands for the retry.
    spec.outcome?.(called.error.code.toLowerCase());
    await recordStep(ctx, spec.tool, started, spec.stepArgs, false, called.text, { intent });
    return called.text;
  } finally {
    await ctx.setActivity('thinking');
  }
}
