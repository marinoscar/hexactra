// The one place the runner host may bind a decision port (E62.8, #1403; decision record console/docs/decisions/decision-model.md,
// "Standard is byte-identical"). It reads only the run's policy snapshot: a Standard run (no `decisionModel` on its snapshot: the mode
// `standard`, absent, or forced to Standard by a switch) gets no port, and the factory is never called. E62.9 binds the gate through this
// function; `test/architecture/decision-port-standard.spec.ts` fails if any other runner file names `DecisionPort`.
import type { DecisionPort } from '@marinoscar/hexactra-agent';

import { readSnapshotDecisionModel } from '../../decision-model/run-agent-mode.service';
import type { RunPolicySnapshot } from '../../policies/policy-snapshot';

/** The run's decision port: null for a Standard run (the factory is not called), else what the factory gives (null when none). */
export function decisionPortFor(snapshot: Pick<RunPolicySnapshot, 'decisionModel'> | null | undefined, make: () => DecisionPort | null): DecisionPort | null {
  if (readSnapshotDecisionModel(snapshot) === null) return null;
  return make();
}
