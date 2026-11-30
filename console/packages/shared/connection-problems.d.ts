// The one table of connection problems (E58.17, #1245). See connection-problems.js.

export type ConnectionProblemAction = 'reconnect' | 'test' | 'resume' | 'change_capabilities' | 'provider_console' | 'admin_settings' | 'none';

export interface ConnectionProblemEntry {
  /** The card's chip, in words ("Sign-in rejected", "API off"). */
  readonly chip: string;
  /** What happened, in one sentence. May hold `{provider}` and `{api}`. */
  readonly headline: string;
  /** The one thing that fixes it. */
  readonly fix: string;
  readonly action: ConnectionProblemAction;
  /** Only an administrator can fix it. */
  readonly who?: 'owner' | 'admin';
  /** A Google-only hint under the headline. */
  readonly note?: string;
}

export declare const CONNECTION_PROBLEMS: Readonly<Record<string, ConnectionProblemEntry>>;
export declare const CONNECTION_PROBLEM_ACTIONS: readonly ConnectionProblemAction[];
export declare const ACTION_LABELS: Readonly<Record<ConnectionProblemAction, string>>;

export interface ConnectionProblem {
  code: string;
  chip: string;
  headline: string;
  fix: string;
  /** The headline and the fix in one paragraph. */
  text: string;
  action: ConnectionProblemAction;
  /** The button's words ('' for `none`). */
  actionLabel: string;
  who: 'owner' | 'admin';
  note: string | null;
}

export declare function connectionProblem(code: string, opts?: { provider?: string | null; api?: string | null; admin?: boolean }): ConnectionProblem;

export interface StageLike {
  id: string;
  status: string;
  code?: string | null;
  remedy?: string | null;
  data?: Record<string, string | number | boolean>;
}

export interface StagesProblem {
  code: string;
  status: string;
  stageId: string;
  api?: string;
  capabilityChecks: number;
  capabilityFailures: number;
  /** Every capability check failed, for the same reason (more than one). */
  sameCause: boolean;
}

export declare function stageProblemCode(stage: StageLike): string;
export declare function problemOfStages(stages: readonly StageLike[] | unknown): StagesProblem | null;
