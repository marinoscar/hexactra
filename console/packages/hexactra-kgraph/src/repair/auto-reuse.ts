// When a learned procedure may switch its task to "Learn and reuse" by itself (E59.8, #1299). Pure. A procedure that sends, pays, names a
// recipient, uploads or writes to an account never switches by itself: the owner reviews it and switches. The commit-class gates of a
// reuse run are unchanged either way (its first run is a verification run that asks before every step that sends or pays).
import type { Element, ProcedureVersion, Step, Tool } from '../schema';
import { isApiFamily } from '../validate/validate';
import { RECIPIENT_ARG } from './classify';

/** Why a procedure waits for the owner instead of switching by itself. Codes, never a value. */
export type ReuseBlocker = 'commit_step' | 'commit_target' | 'recipient' | 'upload' | 'payment' | 'account_write';

export interface ReuseBlock {
  reason: ReuseBlocker;
  /** The step's id, when one step is the reason. */
  step?: string;
  /** The tool's name (a call step), or the category of a control that commits (`purchase`, `send`, ...). Never a value. */
  detail?: string;
}

export interface ReuseSafetyInput {
  version: ProcedureVersion;
  /** The tools the version's steps used, as the server recorded them (name, family, commits). */
  tools: readonly Tool[];
  /**
   * The category of a control that commits something (a "Pay" or "Send" button), from the host's own classifier of the element's recorded
   * facts (role, label, input type); null for an ordinary control. Optional: without it, only the steps' own commit facts count.
   */
  commitTarget?: (element: Element) => string | null;
}

const UPLOAD = /upload/i;
const PAYMENT = /(^|_)(pay|payment|charge|checkout|purchase|card)(_|$)/i;
/** Tool families that reach the owner's accounts or added tools: a call that commits there is an account write. */
const isAccount = (t: Tool | undefined) => Boolean(t && isApiFamily(t.family));
/**
 * Typing a saved login into a sign-in form (`type_secret`, family `secrets`) is commit-class (intent-recorded, never repeated when its
 * outcome is unknown) but sends nothing anywhere: a keep-alive that signs in may still switch. A saved card is a payment (below).
 */
const isSignIn = (name: string, t: Tool | undefined) => name === 'type_secret' || t?.family === 'secrets';

/** Every reason the version cannot switch to reuse by itself; empty when it is safe to. */
export function reuseBlockers(input: ReuseSafetyInput): ReuseBlock[] {
  const tools = new Map(input.tools.map((t) => [t.name, t]));
  const elements = new Map(input.version.elements.map((e) => [e.id, e]));
  const out: ReuseBlock[] = [];
  const seen = new Set<string>();
  const add = (b: ReuseBlock) => {
    const k = `${b.reason}:${b.step ?? ''}:${b.detail ?? ''}`;
    if (!seen.has(k)) (seen.add(k), out.push(b));
  };
  const toolNames = (s: Step): string[] => (s.kind === 'call' ? [s.tool] : s.kind === 'agent' ? s.tools : []);
  for (const s of input.version.steps) {
    for (const name of toolNames(s)) {
      const t = tools.get(name);
      const commits = ((s.kind === 'call' && s.commitClass) || t?.commits === true) && !isSignIn(name, t);
      if (UPLOAD.test(name)) add({ reason: 'upload', step: s.id, detail: name });
      else if (PAYMENT.test(name)) add({ reason: 'payment', step: s.id, detail: name });
      else if (commits && isAccount(t)) add({ reason: 'account_write', step: s.id, detail: name });
      else if (commits) add({ reason: 'commit_step', step: s.id, detail: name });
    }
    if (s.kind !== 'call' && s.commitClass) add({ reason: 'commit_step', step: s.id });
    if (s.kind === 'call') {
      for (const [arg, b] of Object.entries(s.args)) if (RECIPIENT_ARG.test(arg) && b.kind !== 'parameter') add({ reason: 'recipient', step: s.id, detail: s.tool });
      const el = s.element ? elements.get(s.element) : undefined;
      const category = el && input.commitTarget ? input.commitTarget(el) : null;
      if (category) add({ reason: category === 'purchase' || category === 'payment' ? 'payment' : 'commit_target', step: s.id, detail: category });
    }
  }
  for (const r of input.version.secretRefs) if (r.kind === 'card') add({ reason: 'payment', detail: 'saved card' });
  return out;
}

/** One of the task's latest successful runs, as the host read it from the server's records. */
export interface ReuseRunFact {
  /** The run compiled to the same steps as the candidate (it is the candidate's source run, or it matched it). */
  matches: boolean;
  /** Handoffs the run asked for (a code, a sign-in, a confirmation). */
  handoffs: number;
}

/** How many of the latest successful runs must match the candidate, with no handoff, before reuse is considered. */
export const AUTO_REUSE_RUNS = 2;

export type AutoReuseDecision = { kind: 'switch' } | { kind: 'suggest'; blockers: ReuseBlock[] } | { kind: 'wait' };

/**
 * The rule (E59.8): the task's latest `AUTO_REUSE_RUNS` successful runs (newest first) all matched the candidate with no handoff. Then a
 * candidate with no blocker switches the task to reuse by itself; one with a blocker is suggested to the owner. Otherwise nothing yet.
 */
export function autoReuseDecision(runs: readonly ReuseRunFact[], blockers: readonly ReuseBlock[]): AutoReuseDecision {
  const latest = runs.slice(0, AUTO_REUSE_RUNS);
  if (latest.length < AUTO_REUSE_RUNS || !latest.every((r) => r.matches && r.handoffs === 0)) return { kind: 'wait' };
  return blockers.length === 0 ? { kind: 'switch' } : { kind: 'suggest', blockers: [...blockers] };
}
