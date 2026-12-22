// Whether the agent said a fixed line, from the words of the live model as it speaks (#1624). The model often goes straight on after the
// line it was asked to say, so the end of its whole stretch of speech comes far too late to start a recording by.

export interface SaidOptions {
  /** Gives every piece of the agent's words to `on`, in order; returns how to stop. */
  words(on: (text: string) => void): () => void;
  /** Whether what was heard so far holds the line. */
  said(heard: string): boolean;
  /** The agent's stretch of speech ended (or could not start: a rejection). */
  spoken: Promise<void>;
  /** The words come a little before their sound: wait this long after the line for it to be heard. */
  settleMs: number;
  timeoutMs: number;
}

/**
 * Resolves once the line was said, rejects when it was not within `timeoutMs`. Speech that ended without the line does not count; only
 * a model that sends no words at all is taken at the end of its speech.
 */
export function waitSaid(o: SaidOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    let heard = '';
    let settle: NodeJS.Timeout | null = null;
    const finish = (error?: Error) => {
      stop();
      clearTimeout(limit);
      if (settle) clearTimeout(settle);
      if (error) reject(error);
      else resolve();
    };
    const limit = setTimeout(() => finish(new Error('not_said')), o.timeoutMs);
    const stop = o.words((text) => {
      heard += text;
      if (!settle && o.said(heard)) settle = setTimeout(() => finish(), o.settleMs);
    });
    o.spoken.then(
      () => void (heard || finish()),
      () => undefined,
    );
  });
}
