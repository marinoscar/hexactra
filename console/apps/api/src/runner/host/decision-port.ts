// The one place the runner host may bind a decision port (E62.8, #1403; decision record console/docs/decisions/decision-model.md,
// "Standard is byte-identical"). It reads only the run's policy snapshot: a Standard run (no `decisionModel` on its snapshot: the mode
// `standard`, absent, or forced to Standard by a switch) gets no port, and the factory is never called. E62.9 binds the gate through this
// function (`decisionGateFor`, below); `test/architecture/decision-port-standard.spec.ts` fails if any other runner file names `DecisionPort`.
import type { DecisionPort, Ports } from '@marinoscar/hexactra-agent';

import { ACTING_THRESHOLDS } from '../../decision-model/acting-thresholds';
import { readSnapshotDecisionModel } from '../../decision-model/run-agent-mode.service';
import type { DecisionGateBinding, DecisionGateWho } from '../../decision-model/decision-gate.service';
import type { RunPolicySnapshot } from '../../policies/policy-snapshot';

/** The run's decision port: null for a Standard run (the factory is not called), else what the factory gives (null when none). */
export function decisionPortFor(snapshot: Pick<RunPolicySnapshot, 'decisionModel'> | null | undefined, make: () => DecisionPort | null): DecisionPort | null {
  if (readSnapshotDecisionModel(snapshot) === null) return null;
  return make();
}

/** What the host needs to bind the gate: the decision gate's services (E62.9). */
export interface DecisionGateDeps {
  decisionGate?: DecisionGateBinding;
}

/**
 * The run's decision gate (E62.9, #1404), or undefined: then `ports.decision` is absent and the loop is byte-identical. Reached through
 * {@link decisionPortFor} only, so a Standard snapshot never constructs a port (and reads no setting). The snapshot's `live` points are the
 * ones that act (E62.10 resolves them at run start: `resolveLivePoints`); absent or empty, every point runs in shadow. A benchmark trial's snapshot has the field only for an arm whose frozen mode is
 * the decision model (E62.17), so a Standard (baseline) arm is never bound and the harness's `baseline` flag is never needed. A `compare` setting is resolved to one
 * concrete arm before the snapshot is written (E62.12), so a snapshot never holds it.
 */
export async function decisionGateFor(d: DecisionGateDeps, snapshot: Pick<RunPolicySnapshot, 'decisionModel'> | null | undefined, who: DecisionGateWho): Promise<NonNullable<Ports['decision']> | undefined> {
  const gate = d.decisionGate;
  const dm = readSnapshotDecisionModel(snapshot);
  if (!gate || !dm) return undefined;
  const run = { userId: who.userId, orgId: who.orgId, runId: who.runId };
  const port = decisionPortFor(snapshot, () => gate.backendPort(run));
  if (!port) return undefined;
  let identity: Awaited<ReturnType<typeof gate.identity>> | undefined;
  try {
    identity = await gate.identity();
  } catch {
    identity = undefined;
  }
  return {
    port,
    live: dm.live ?? [],
    enabled: () => gate.enabled(who.orgId),
    record: (rows) => gate.record(run, rows),
    ...(identity ? { identity } : {}),
    // E62.18 (#1471): the gate reads the same thresholds the live points were resolved with (`ACTING_THRESHOLDS`: the row's τ, acting
    // before calibration), so its per-question check agrees. `gate.thresholds` is for tests only; the service never sets it.
    thresholds: gate.thresholds ?? ACTING_THRESHOLDS,
  };
}
