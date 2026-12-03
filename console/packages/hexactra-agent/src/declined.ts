// A declined question ends the run (E59.11, #1317). The owner said no to a takeover in run 780bf6ed, from their phone, and the run went back
// to thinking: it had nothing left to try that the owner wanted. Now a takeover or a question the owner declined ends the run as failed,
// with the typed stop reason `owner_declined`. A confirmation declined is still an answer (the step is not done; the run goes on and says
// so). Pure: the host folds the answer and applies it.
import type { RunStopReason } from './budget';

/** What the rule reads of the answer, from the server's record of the question (never the model's words). */
export interface DeclinedAnswer {
  /** The handoff was completed with an answer. A denied confirmation is a completed answer: the run goes on and says it was not done. */
  completed: boolean;
  /** The broker's outcome: `cancelled` when the owner declined it. Null or absent: not answered (expired, the handoff ended). */
  outcome?: string | null;
  /** The question's input type (`takeover`, `text`, `credentials`, …). */
  input: string;
  /** The question's kind (`confirmation`, `login`, `other`, …). */
  kind?: string;
  /** The question asked to approve one call through a connection (E39.7): its own answer says to continue without it. */
  connectionCall?: boolean;
}

/** How a run ends when the owner declined what it asked; null when the run goes on as before. */
export function declinedEnd(a: DeclinedAnswer): { error: string; stopReason: RunStopReason } | null {
  if (a.completed || a.connectionCall || a.outcome !== 'cancelled') return null;
  // A confirmation's "no" is an answer: the step is not done, and the run says so (a payment, a passkey, a send), as before.
  if (a.kind === 'confirmation' || a.input === 'confirm') return null;
  const what = a.input === 'takeover' ? 'take over the browser' : 'answer the question';
  return { error: `The owner declined to ${what}, so the run ended here.`, stopReason: 'owner_declined' };
}
