// The decision gate's port (E62.9, #1404; decision record console/docs/decisions/decision-model.md, "When it acts", "Back to the LLM",
// "Shadow first"): what the host binds so the loop asks a fast decision model before the LLM call. Absent (every Standard run), the loop
// does exactly what it did before epic E62: nothing here is built or called.
import type { DecisionPort } from './decision';
import type { DecisionThresholdsLookup } from '../decision-thresholds';

/**
 * A decision point (white paper §6): D1 the next routine action, D2 did the last action land, D3 the page type; `judge` is D5, the Knowledge
 * Graph replay (its `judge` step, the recovery ladder's re-find, and the class of a mismatch; E62.10). A point is **live** only when the
 * run's snapshot names it AND the answering model version's thresholds are calibrated for it; otherwise it runs in shadow (asked and
 * recorded, never acted on).
 */
export type DecisionPoint = 'd1' | 'd2' | 'd3' | 'judge';
export const DECISION_POINTS = ['d1', 'd2', 'd3', 'judge'] as const satisfies readonly DecisionPoint[];

/**
 * The question a record row is about: the three points, D1's companion yes/no (`fits`), and D5's questions (E62.10): a replay's `judge`
 * step, the re-find choice (`refind`) and its companion yes/no (`rf_fits`), and the class of a mismatch (`mismatch`).
 */
export type DecisionRecordPoint = 'd1' | 'fits' | 'd2' | 'd3' | 'judge' | 'refind' | 'rf_fits' | 'mismatch';

/**
 * Why a round the decision model was asked about went to the LLM (a closed list; never page or model text):
 * - `shadow`: the rules would have acted, but the point is not live for this run;
 * - `not_calibrated`: the backend's model version has no stored thresholds (never live);
 * - `no_answer`: the call failed, timed out, was refused or answered outside the offered set;
 * - `not_landed`: D2 did not say yes to the last decision-model step;
 * - `page_type`: D3 named a page that is not ordinary content (sign-in, banner, error, CAPTCHA, loading without a live wait);
 * - `no_options`: the page offered no routine option;
 * - `none`: D1 chose "none of these";
 * - `orders_disagree`: the two shuffled orders chose different options;
 * - `fits_low`: the companion yes/no was below its band;
 * - `low_p`: D1's probability was below the version's threshold;
 * - `not_routine`: the option maps to no routine action of the run (or the existing behaviour a page type starts did not apply);
 * - `commit_class`: the action would be commit-class (a commit tool, an intent the harness would record, or, read from the page just
 *   before acting, a control that submits a form or commits; E62.11): never run;
 * - `stall` (E62.11): the stall detector fired on the decision model's own steps; nothing was asked (no answer, no p), and no
 *   decision-model step runs until the LLM next updates the plan.
 */
export type DecisionHandBack = 'shadow' | 'not_calibrated' | 'no_answer' | 'not_landed' | 'page_type' | 'no_options' | 'none' | 'orders_disagree' | 'fits_low' | 'low_p' | 'not_routine' | 'commit_class' | 'stall';

/** One question asked in one round, as the host keeps it (`dm_decisions`). Ids, values and numbers only: never the state's text. */
export interface DecisionRecord {
  /** The run's round counter (`memory.chunks`). */
  round: number;
  /** The step the decision model ran (`run_steps.seq`) when it acted; otherwise the sequence the round's next step takes. */
  seq: number;
  point: DecisionRecordPoint;
  backend: string;
  model: string;
  modelVersion: string;
  /** The value read (an option id we built, a page type, `yes`/`no`), or null when unanswered or outside the offered set. */
  answer: string | null;
  /** That value's probability; for D1 the lower of the two orders'. Null when unanswered. */
  p: number | null;
  /** D1 only: whether both shuffled orders chose the same option. */
  agree: boolean | null;
  /** Whether the round's action came from this question (the step at `seq` was chosen by the decision model). */
  acted: boolean;
  /** Why the round went to the LLM; null when the decision model acted. */
  handBack: DecisionHandBack | null;
  /** The call's latency, in ms. */
  latencyMs: number;
  /** Whether the point was live for this run (false: shadow). */
  live: boolean;
  /** The tool the decision model ran (or would have run, in shadow), or null. */
  tool: string | null;
}

/**
 * What the host binds as `ports.decision`, only for a run whose snapshot says `decision_model` or `compare` (E62.8's `decisionPortFor`).
 * A correct binding guarantees: `port` never throws (wrap it in `safeDecisionPort`); `enabled` reads the administrator's kill switch fresh
 * and answers false on any error; `record` never changes the run (the gate also catches a throw).
 */
export interface DecisionGatePort {
  port: DecisionPort;
  /** The points the run's snapshot marks live; empty (the default): shadow only. */
  live: readonly DecisionPoint[];
  /** The kill switch, read before every decision-model round. False: the round goes to the LLM and nothing is asked. */
  enabled(): Promise<boolean>;
  /** Keeps the rows of one round. */
  record(rows: DecisionRecord[]): void | Promise<void>;
  /** The deadline of one call, in ms (default {@link DECISION_ASK_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** The backend and model the host configured, for the record of a call that gave no answer (a reply names its own). */
  identity?: { backend: string; model: string; modelVersion: string };
  /** A benchmark's baseline arm: never eligible. */
  baseline?: boolean;
  /** How the gate finds a version's thresholds (default `decisionThresholdsFor`, the calibrated table). A test passes its own; never a setting. */
  thresholds?: DecisionThresholdsLookup;
}

/** The default deadline of one call (2 s, the same as the adapters' and the threat model's): after it the round goes to the LLM. */
export const DECISION_ASK_TIMEOUT_MS = 2_000;
