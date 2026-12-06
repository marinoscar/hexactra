// The step numbers a Knowledge Graph procedure ran without the model (E62.13, #1408): the comparison view names such a step's decider
// `procedure` (console docs/decisions/decision-model.md, "Decider of a step"). Kept in the run's memory (`kgraphStepSeqs`, stored with it in
// `runs.transcript`), only while a replay or `run_procedure` runs: a run without the Knowledge Graph never gets the field. Numbers only.
import type { ObserverPort } from '@marinoscar/hexactra-agent';

import { PROCEDURE_SEQS_FIELD } from '../../../decision-model/step-decider';

/** The most step numbers one run keeps. */
export const MAX_PROCEDURE_SEQS = 2_000;

type SeqMemory = { [PROCEDURE_SEQS_FIELD]?: number[] };

/** Notes each call's recorded steps in the memory, then passes the observation on unchanged. */
export function notingProcedureSeqs(memory: object, next?: ObserverPort): ObserverPort {
  const m = memory as SeqMemory;
  return {
    beforeToolCall: async (c) => {
      await next?.beforeToolCall?.(c);
    },
    toolCall: async (o) => {
      const list = m[PROCEDURE_SEQS_FIELD] ?? [];
      const count = Math.max(1, o.steps.length);
      for (let seq = o.seq - count + 1; seq <= o.seq; seq += 1) if (seq > 0 && !list.includes(seq) && list.length < MAX_PROCEDURE_SEQS) list.push(seq);
      m[PROCEDURE_SEQS_FIELD] = list;
      await next?.toolCall(o);
    },
  };
}
