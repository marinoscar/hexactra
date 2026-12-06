// The gate of the tools that change something through one of the owner's connections (E39.7): send, create, update, delete, append, upload.
// A read never reaches it. It decides from facts the SERVER read (the connection the run lists, the arguments after validation), never from
// the model's words. The owner's decision (E58.6, #1213): a capability the owner switched on is used without a question. So:
//   1. a call the owner already declined is refused, not asked again;
//   2. a call whose last attempt in this run may or may not have happened (an unknown outcome, E38.3) is never done again on its own: the
//      owner is asked, on a card the server built from the validated arguments, and only that very call goes ahead once they approve;
//   3. otherwise the call goes ahead: the account (or added tool) and its capability are switched on, or the tool would not be offered and
//      its request would be a refusal. No saved approval is read, needed or created. Crash safety, Stop, Pause, the intent step and the
//      audit trail are unchanged (`commit.ts`).
import { clip, targetUnknown, type Gate, type GateVerdict } from '@marinoscar/hexactra-agent';
import type { HostContext } from '../context';
import { CONNECTION_GATE, intentTarget, type ConnectionDecision, type ConnectionGateRequest } from '../tools/connections/support';

/** The card's prompt, from the server's facts: "Send an email with Work", then each labelled fact. */
export function cardPrompt(action: NonNullable<ConnectionGateRequest['action']>): string {
  return clip([`The agent asks to ${action.display ?? `${action.tool.replace(/_/g, ' ')} with "${action.connectionLabel}"`}.`, ...action.lines.map((l) => `${l.label}: ${l.value}`)].join('\n'), 2_000);
}

export const connectionGate: Gate<HostContext> = {
  name: CONNECTION_GATE,
  async check(ctx, raw, call): Promise<GateVerdict> {
    const r = raw as ConnectionGateRequest;
    const tool = call.tool;
    if (r.refusal) return { kind: 'refuse', text: r.refusal, step: { action: tool, args: r.connection ? { connection: r.connection.label } : {}, summary: clip(r.refusal, 300) } };
    const conn = r.connection!;
    const action = r.action!;
    const hash = action.hash ?? '';
    const mem = ctx.memory.connections ?? {};
    ctx.ports.telemetry.gated('connection');

    if ((mem.declined ?? []).some((d) => d.connectionId === conn.id && d.tool === tool && d.argsHash === hash)) {
      return { kind: 'refuse', text: 'The owner declined this exact call. It was not done. Do not try it again; tell the owner it was not done.', step: { action: tool, args: { connection: conn.label }, summary: 'declined by the owner earlier; not asked again' } };
    }
    // The run is already about to wait, stop or hand on: nothing more is asked or done.
    if (ctx.state.stop) return { kind: 'refuse', text: 'The run is about to wait or stop. Do not call more tools in this round.' };
    // Only the very call the owner approved, once.
    if (mem.approved && mem.approved.connectionId === conn.id && mem.approved.tool === tool && mem.approved.argsHash === hash) {
      return { kind: 'allow', data: { request: r, via: 'approved', prompt: mem.approved.prompt } satisfies ConnectionDecision };
    }
    // Switched on and no unknown outcome to settle: it goes ahead without a question (E58.6). Not in the second run of a paired comparison
    // (E62.12, `asksEveryCommit`, from `dm_comparisons`): there every write asks the owner, whatever is switched on.
    if (!ctx.ext.asksEveryCommit && !targetUnknown(ctx.memory, intentTarget(tool, conn.id))) return { kind: 'allow', data: { request: r, via: 'on' } satisfies ConnectionDecision };
    // The last attempt may or may not have happened (or the run is the second of a pair): the owner says whether to do it. No saved approval covers it.
    const prompt = cardPrompt(action);
    const parsed = ctx.ports.questions.parse({ kind: 'confirmation', input: 'confirm', prompt, confirmLabel: 'Approve', denyLabel: 'Decline', risk: 'high' });
    if (!parsed.ok) return { kind: 'refuse', text: `Could not ask the owner: ${parsed.message}.` };
    const spec = { ...parsed.spec, action, prompt, stepSummary: `approval of: ${action.summary}` };
    return { kind: 'ask', question: spec, text: 'Asked the owner to approve this. The run waits for their answer: do not call anything else this round.' };
  },
};
