import type { ApprovalPort } from './approvals';
import type { ClockPort, IdPort } from './clock';
import type { ControlPort } from './control';
import type { DecisionGatePort } from './decision-gate';
import type { EventsPort } from './events';
import type { ModelPort } from './model';
import type { ObserverPort } from './observer';
import type { PicturePort } from './picture';
import type { PolicyPort } from './policy';
import type { QuestionPort } from './questions';
import type { RoundStatePort } from './round-state';
import type { RunStorePort } from './run-store';
import type { TelemetryPort } from './telemetry';

/** Everything the harness reaches outside itself through, bound once per job by the host. */
export interface Ports {
  model: ModelPort;
  store: RunStorePort;
  questions: QuestionPort;
  control: ControlPort;
  policy: PolicyPort;
  events: EventsPort;
  telemetry: TelemetryPort;
  clock: ClockPort;
  ids: IdPort;
  /** Absent: every gated step asks. */
  approvals?: ApprovalPort;
  /** Absent: no step carries a trace picture. */
  pictures?: PicturePort;
  /** Absent: nothing watches tool calls (E46.5). */
  observer?: ObserverPort;
  /** Absent: no round is recorded (E62.3, the owner's opt-in masked capture). */
  roundStates?: RoundStatePort;
  /** Absent (every Standard run): no decision model is asked and the loop is byte-identical (E62.9). */
  decision?: DecisionGatePort;
}
