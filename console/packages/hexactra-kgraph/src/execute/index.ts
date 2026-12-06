// The executor (`@marinoscar/hexactra-kgraph/execute`, E46.8).
export { executeProcedure, getPath, pathMatches, safePattern, unflatten, type CheckFailure, type ExecuteOptions, type ExecutionReport, type ExecutionStatus, type ResumePoint, type StepReport, type StepResult, type StepStatus } from './execute';
export { charClassOf, checkOutcome, isAuditRun, learnShape, shapeProblem, typeProblem, type CharClass, type DeclaredOutput, type OutcomeVerdict, type OutputShape, type OutputType } from './outcome';
export { RECOVERY_LIMITS, RecoveryLadder, RUNGS, type RecoveryFailure, type RecoveryOptions, type RecoveryOutcome, type RecoveryStrategy, type Rung } from './recovery';
export { withDecisionModel } from './decisions';
