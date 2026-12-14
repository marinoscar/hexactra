/** The types a task parameter may have (E36.6, #552). */
export type TaskParameterType = 'text' | 'number' | 'money' | 'date' | 'choice' | 'phone' | 'email' | 'file' | 'call_number';

/** The saved identity fields a parameter's default may name (E37.6). */
export declare const IDENTITY_DEFAULT_FIELDS: readonly string[];

/**
 * A parameter's default: a fixed value, an attribute of one of the owner's memories (resolved at run time), or a field of the
 * owner's saved identity details (E37.6): never stored or shown, the fabric fills it.
 */
export type TaskParameterDefault = { value: string } | { memory: { id: string; attribute: string } } | { identity: { field: string } };

export interface TaskParameterConstraints {
  min?: number;
  max?: number;
  maxLength?: number;
  pattern?: string;
}

/** A parameter's definition, stored on the task (`tasks.parameters`). */
export interface TaskParameter {
  key: string;
  label: string;
  type: TaskParameterType;
  required: boolean;
  options?: string[];
  help?: string;
  default?: TaskParameterDefault;
  constraints?: TaskParameterConstraints;
  sensitive?: boolean;
}

export interface GoalPlaceholder {
  key: string;
  name: string;
}

export interface GoalError {
  position: number;
  message: string;
}

export type GoalSegment = { text: string } | { key: string; name: string; start: number; end: number };

export declare const MAX_PARAMETERS: number;
export declare const MAX_NAME_LENGTH: number;
export declare const MAX_VALUE_LENGTH: number;
export declare const MAX_PATTERN_LENGTH: number;
export declare const PARAMETER_TYPES: readonly TaskParameterType[];
export declare const MARK_OPEN: string;
export declare const MARK_CLOSE: string;

/** Area codes of the North American Numbering Plan that are not the United States (E64.16; the gate's list). */
export declare const NON_US_AREA_CODES: readonly string[];
/** Premium-rate area codes (E64.16; the gate's list). */
export declare const PREMIUM_AREA_CODES: readonly string[];
export type UsPhoneProblem = 'not_a_number' | 'not_us' | 'emergency' | 'premium';
/** The sentence for each problem. */
export declare const US_PHONE_PROBLEMS: Readonly<Record<UsPhoneProblem, string>>;
/** A written United States number in E.164, or why it cannot be called: the phone number gate's rule (E64.16). */
export declare function normalizeUsPhone(raw: unknown): { ok: true; e164: string } | { ok: false; problem: UsPhoneProblem };
/** Whether `value` has the shape of a `file` parameter's value (E57.6): a file handle (`file_` + ten hex digits) or a file id. */
export declare function isFileValue(value: unknown): boolean;
export declare function paramKey(name: string): string;
export declare function parseGoal(goal: string): { segments: GoalSegment[]; params: GoalPlaceholder[]; errors: GoalError[] };
export declare function parsePlaceholders(goal: string): { params: GoalPlaceholder[]; errors: GoalError[] };
export declare function render(
  goal: string,
  values: Record<string, string | undefined | null>,
  opts?: { mark?: boolean; missing?: (p: GoalPlaceholder) => string; display?: (key: string, value: string) => string },
): string;
export declare function cleanValue(v: string): string;
export declare function patternProblem(pattern: string): string | null;
export declare function todayIn(timeZone?: string | null, now?: Date | number): string;
export declare function formatDate(iso: string): string;
export declare function displayValue(def: Pick<TaskParameter, 'type'> | null | undefined, value: string): string;
export declare function normalizeValue(def: Pick<TaskParameter, 'type' | 'options' | 'constraints'>, raw: unknown, opts?: { timeZone?: string | null; now?: Date | number }): { value: string; error?: undefined } | { error: string; value?: undefined };
export declare function definitionProblems(def: TaskParameter): { key: string; message: string }[];
export declare function reconcileParameters(goal: string, defs: readonly Partial<TaskParameter>[] | null | undefined): { parameters: TaskParameter[]; errors: GoalError[] };
export declare function matchInputKey(parameters: readonly Pick<TaskParameter, 'key' | 'label'>[], name: string): string | null;
