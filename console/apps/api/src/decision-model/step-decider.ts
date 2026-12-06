// Who decided a run's step (E62.13, #1408; decision record `console/docs/decisions/decision-model.md`, "Decider of a step"): the decision
// model when an acting `dm_decisions` row names the step's `seq`, a Knowledge Graph procedure when its replay ran it (the step numbers it
// noted in the run's memory, `kgraphStepSeqs`), else the LLM. A join on server rows; `run_steps` has no column for it. No I/O, no import
// beyond this file, so the runner host can note the replayed steps without loading the comparison view.

/** Who decided a step: the LLM (today's agent), the decision model, or a Knowledge Graph procedure replay. */
export type StepDecider = 'llm' | 'decision_model' | 'procedure';
export const STEP_DECIDERS = ['llm', 'decision_model', 'procedure'] as const satisfies readonly StepDecider[];

/**
 * The step rows a decider is named for: the ones the harness writes for an action it was asked to take (`record`), the agent's own
 * finish and its questions to a person included. A note, a routing step, an intent marker or the run's end decides nothing.
 */
export const DECIDED_STEP_KINDS: readonly string[] = ['action', 'observe', 'finish', 'handoff'];

/** The memory field the Knowledge Graph's replay and `run_procedure` write each replayed step's number to (E62.13). */
export const PROCEDURE_SEQS_FIELD = 'kgraphStepSeqs';

/** The step numbers a run's procedure replays ran, read defensively from the stored memory's field. */
export function procedureSeqsOf(raw: unknown): Set<number> {
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0));
}

/** A step's decider: the decision model when an acting `dm_decisions` row names its `seq`, a procedure when a replay ran it, else the LLM. Null for a step that decides nothing. */
export function deciderOf(step: { seq: number; kind: string }, dm: ReadonlySet<number>, procedure: ReadonlySet<number>): StepDecider | null {
  if (!DECIDED_STEP_KINDS.includes(step.kind)) return null;
  if (dm.has(step.seq)) return 'decision_model';
  if (procedure.has(step.seq)) return 'procedure';
  return 'llm';
}

export type DeciderCounts = Record<StepDecider, number>;

export function deciderCounts(steps: readonly { seq: number; kind: string }[], dm: ReadonlySet<number>, procedure: ReadonlySet<number>): DeciderCounts {
  const out: DeciderCounts = { llm: 0, decision_model: 0, procedure: 0 };
  for (const s of steps) {
    const d = deciderOf(s, dm, procedure);
    if (d) out[d] += 1;
  }
  return out;
}
