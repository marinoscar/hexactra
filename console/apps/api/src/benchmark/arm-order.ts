// The order the policies (the arms) of a benchmark run in, within each challenge and attempt (#1461). Before it, the first policy always
// ran first and the second right after it on the same node and profile, so any drift from one trial to the next (a warm cache, a
// browser profile that keeps state, a provider that slows down) landed on the same policy every time and read as a policy difference.
//
// The order is a seeded, balanced Latin square (a Williams design): the arms are shuffled once from the seed, the challenges are shuffled
// once from the seed, and the challenge's place in that shuffle plus the attempt picks the row. With 2 arms the first one alternates from
// attempt to attempt, and from challenge to challenge, so each arm runs first in half of the pairs (one more with an odd count). With N
// arms each attempt rotates the order, each arm takes each slot once in N attempts, and with an even N each arm follows every other arm
// equally often. The seed is stored with the benchmark (`config.armOrder`), so the same seed gives the same order; each trial row stores
// its slot when the benchmark starts, and the runner reads the slot, never this function.
import { createHash, randomBytes } from 'node:crypto';

/** The method's identifier, stored with the seed: a change to the construction gets a new one. */
export const ARM_ORDER_METHOD = 'williams/1' as const;

export interface ArmOrder {
  method: string;
  /** 32 hex characters, chosen when the benchmark starts. */
  seed: string;
}

/** A new benchmark's arm order: a fresh random seed. */
export function newArmOrder(): ArmOrder {
  return { method: ARM_ORDER_METHOD, seed: randomBytes(16).toString('hex') };
}

const keyOf = (seed: string, scope: string, id: string): string => createHash('sha256').update(`${seed}\0${scope}\0${id}`).digest('hex');

/** The items in the order of their seeded keys: the same seed and items always give the same order. */
export function seededShuffle(seed: string, scope: string, items: readonly string[]): string[] {
  return items
    .map((id, i) => ({ id, i, key: keyOf(seed, scope, id) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.i - b.i))
    .map((x) => x.id);
}

/**
 * The rows of a Williams square for n arms (indexes 0..n-1): row i is the first row plus i. The first row is 0, 1, n-1, 2, n-2, ...,
 * so with an even n each arm follows every other arm once; with an odd n the mirrored rows are added (2n rows) for the same balance.
 * Every arm takes every slot once in any n consecutive rows.
 */
export function williamsRows(n: number): number[][] {
  if (n <= 0) return [];
  const first: number[] = [0];
  for (let lo = 1, hi = n - 1; first.length < n; ) {
    first.push(lo++);
    if (first.length < n) first.push(hi--);
  }
  const rows = Array.from({ length: n }, (_, i) => first.map((x) => (x + i) % n));
  return n % 2 === 1 && n > 1 ? [...rows, ...rows.map((r) => [...r].reverse())] : rows;
}

/** The arms of one challenge and attempt in the order they run (first is slot 0). */
export function armOrderFor(order: Pick<ArmOrder, 'seed'>, challengeIds: readonly string[], policyRefs: readonly string[], challengeId: string, trialIndex: number): string[] {
  if (policyRefs.length <= 1) return [...policyRefs];
  const arms = seededShuffle(order.seed, 'arms', policyRefs);
  const rows = williamsRows(arms.length);
  const rank = Math.max(0, seededShuffle(order.seed, 'challenges', challengeIds).indexOf(challengeId));
  const row = rows[(rank + trialIndex) % rows.length]!;
  return row.map((i) => arms[i]!);
}

/**
 * Every trial's slot, by challenge, attempt and policy: what a benchmark stores on its trial rows when it starts. `slotOf` answers for
 * any trial of the config (a challenge or policy it does not name gets null).
 */
export function armSlots(order: Pick<ArmOrder, 'seed'>, challengeIds: readonly string[], policyRefs: readonly string[]): (challengeId: string, trialIndex: number, policyRef: string) => number | null {
  const challenges = seededShuffle(order.seed, 'challenges', challengeIds);
  const arms = seededShuffle(order.seed, 'arms', policyRefs);
  const rows = williamsRows(arms.length);
  return (challengeId, trialIndex, policyRef) => {
    const rank = challenges.indexOf(challengeId);
    const arm = arms.indexOf(policyRef);
    if (rank < 0 || arm < 0) return null;
    if (arms.length === 1) return 0;
    return rows[(rank + trialIndex) % rows.length]!.indexOf(arm);
  };
}
