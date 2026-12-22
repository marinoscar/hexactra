// The audio tracks a recording mixes (#1624). A recording starts when the call is answered, and the other party's audio may reach the room
// a moment later: wait for it instead of giving the recording up.

/** Calls `find` until it gives something. Rejects after `timeoutMs`, or as soon as `wanted` says no (the recording was stopped meanwhile). */
export async function waitFor<T>(find: () => T | null, wanted: () => boolean, timeoutMs: number, everyMs = 50): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (!wanted()) throw new Error('stopped');
    const found = find();
    if (found) return found;
    if (Date.now() >= until) throw new Error('no audio track to record');
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}
