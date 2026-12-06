// The decision model in a replay (D5, E62.10, #1405): a `JudgePort` that asks the decision model first and the host's own judge when it
// answers null. Without a `DecisionKgraphPort` (every run whose agent mode is not `decision_model`) the host's judge is returned as it is,
// so the replay is byte-identical. Neither path changes a procedure: a judge step still stores no run-written instruction.
import type { DecisionKgraphPort, JudgePort, JudgeRequest, JudgeResult, LocateRequest } from '../ports';

async function quietly<T>(fn: () => Promise<T | null>): Promise<T | null> {
  try {
    return (await fn()) ?? null;
  } catch {
    return null;
  }
}

/** The host's judge, asking the decision model first when one is bound. The answer must still fit the step's schema (the executor checks it). */
export function withDecisionModel(judge: JudgePort, decisions: DecisionKgraphPort | null | undefined): JudgePort {
  if (!decisions) return judge;
  const out: JudgePort = {
    judge: async (req: JudgeRequest): Promise<JudgeResult> => (await quietly(() => decisions.judge(req))) ?? judge.judge(req),
    locate: async (req: LocateRequest) => (await quietly(() => decisions.locate(req))) ?? (judge.locate ? judge.locate(req) : { mark: null }),
  };
  return out;
}
