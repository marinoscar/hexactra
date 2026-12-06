// The ports of the agent harness: the only way it reaches the outside world. A host implements them; `harness/testing/` has an
// in-memory fake of each. Each port's doc comment says what a correct implementation guarantees.
export type { ApprovalPort, SavedApproval } from './approvals';
export type { ClockPort, IdPort } from './clock';
export type { ControlPort } from './control';
export type { DecisionAnswer, DecisionChoiceQuestion, DecisionOption, DecisionPort, DecisionQuestion, DecisionResult, DecisionScoreQuestion, DecisionYesNoQuestion } from './decision';
export { NONE_OPTION_ID } from './decision';
export type { DecisionGatePort, DecisionHandBack, DecisionPoint, DecisionRecord, DecisionRecordPoint } from './decision-gate';
export { DECISION_ASK_TIMEOUT_MS, DECISION_POINTS } from './decision-gate';
export type { EventsPort } from './events';
export type { ModelPort, ModelRequest, ModelResult, ModelRoute, ModelStep, ModelTool } from './model';
export { ModelUnavailable } from './model';
export type { ObservedStep, ObserverPort, ToolCallObservation } from './observer';
export type { Picture, PicturePort } from './picture';
export type { PolicyPort, RunPolicy, TierRouting } from './policy';
export type { Ports } from './ports';
export type { OpenedQuestion, QuestionPort, QuestionSpec } from './questions';
export type { RoundStatePort, RoundStateRecord, RoundStateView } from './round-state';
export type { CheckpointInput, CommitStepInput, MarkCoverageDelta, NewStep, RunStorePort, StepPatch, StoredStep, Transition } from './run-store';
export type { StepFacts, TelemetryPort, ToolCallMeta } from './telemetry';
