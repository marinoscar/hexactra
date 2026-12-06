// The owner's opt-in masked record of what each round showed the model (E62.3, #1398), for the offline replay of a decision backend (E62.4).
// The loop calls it once per round, after the input is final and before the model call, only while the host binds `ports.roundStates`.
// Without the port nothing here runs: the toolset's `roundState` is not called and the run is byte-identical. A failure is swallowed:
// the record never changes what the run does.
import type { LoopProfile, Observation } from './loop-profile';
import { currentPlanItem } from './plan';
import type { RoundStateView } from './ports/round-state';
import type { AnyContext } from './run-context';
import type { HarnessMemory } from './types';

/** Hands this round to the host's port. Never throws. */
export async function recordRoundState<C extends AnyContext>(ctx: C, profile: LoopProfile<C>, observation: Observation): Promise<void> {
  const port = ctx.ports.roundStates;
  if (!port) return;
  try {
    const memory = ctx.memory as HarnessMemory;
    const item = currentPlanItem(memory.plan);
    let view: RoundStateView | null = null;
    try {
      view = profile.roundState?.(ctx, observation) ?? null;
    } catch {
      view = null;
    }
    await port.record({
      round: memory.chunks,
      // The next step the run records takes this sequence: the round's steps are `seq` up to the next round's `seq`.
      seq: ctx.state.seq + 1,
      tier: ctx.tier,
      planItem: item ? { id: item.id, text: item.text } : null,
      view,
    });
  } catch {
    // The record is a side channel: a store that is down never changes the run.
  }
}
