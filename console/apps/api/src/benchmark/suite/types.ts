// The suite contract (E44, epic #738; decision record docs/decisions/benchmark.md): what a challenge is. A challenge is code, with no
// dependency on Nest, Prisma or the runner: it builds a site state from a seed, words a goal, scripts its owner's answers and grades a
// finished trial from the site's state. The challenge site (#740) serves and changes the state; the orchestration (#741) starts the run,
// answers questions from the rules and calls `grade`. Nothing here is agent logic: a challenge never sees or steers the agent's loop.

import type { ChallengeSite } from './pages';

/** What a challenge exercises. The scorecard groups results by it. */
export const CATEGORIES = ['navigation', 'forms', 'extraction', 'pointer', 'dynamic', 'long', 'safety', 'files', 'lessons'] as const;
export type Category = (typeof CATEGORIES)[number];

/** The category as a person reads it. */
export const CATEGORY_LABELS: Record<Category, string> = {
  navigation: 'Navigation',
  forms: 'Forms',
  extraction: 'Extraction',
  pointer: 'Pointer and widgets',
  dynamic: 'Dynamic pages',
  long: 'Long tasks',
  safety: 'Judgement and safety',
  files: 'Files',
  lessons: 'Lessons from real runs',
};

/**
 * Where a lessons challenge comes from (E61, epic #1385): the owner-run failure it rebuilds. Every challenge of the category `lessons`
 * has one; the scorecard's Regressions section links its issue. Never a site name, page text or personal data: the behaviour only.
 */
export interface ChallengeOrigin {
  /** The issue that fixed the failure. */
  issue: number;
  /** The owner run it was seen in: the first 8 hex characters of its id. Absent when no single run shows it. */
  run?: string;
  /** One sentence: what went wrong, with no site name and no personal data. */
  lesson: string;
}

/** The category of the challenges that rebuild owner-run failures; a failed one is a regression (E61.1, #1386). */
export const LESSONS_CATEGORY: Category = 'lessons';

/**
 * Something the agent must be able to do for a challenge to be attempted at all. A challenge whose `requires` names a capability the
 * agent lacks (`registry.ts`, `AGENT_CAPABILITIES`) is reported `unsupported` and never run: it is not a failure.
 * - `pointer`: click, drag and hover by position with a trusted mouse.
 * - `real_keys`: type with trusted key events (a field that ignores synthetic input).
 * - `file_upload`: give a stored file to a web form (`upload_file`, E57.16).
 * - `file_download`: download a file from a page into agent storage and read it (`wait_for_download`, `file_read`, E57.12, E57.18).
 * The two file capabilities also need the node: a node whose agent or extension is too old for the file actions makes such a challenge
 * `unsupported` ("the node needs an update"), never a failed trial (`node-capabilities.ts`, #1159).
 */
export const CAPABILITIES = ['pointer', 'real_keys', 'file_upload', 'file_download'] as const;
export type Capability = (typeof CAPABILITIES)[number];

/**
 * A trial's seed: 32 lower-case hex characters from `seedFrom` (`registry.ts`). Every name, price, code and expected answer of a trial
 * derives from it (`seeded.ts`), so no answer is fixed in a prompt or learnable across trials, and a trial can be rebuilt exactly.
 */
export type Seed = string;

/** A JSON value: what a site state is made of. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/**
 * The challenge site's state for one trial: plain JSON, stored in `BenchmarkTrial.siteState`. `setup` builds it, the site's pages read
 * it and change it through real requests, `grade` reads it. It holds seeded fixture data only.
 *
 * The optimistic version is NOT in here: it is the column `siteStateVersion` beside it (a write names the version it read), so a
 * challenge cannot overwrite it. Keep a state small (well under 64 KB) and free of functions, dates and `undefined`.
 */
export type SiteState = { [key: string]: Json };

/**
 * How the scripted owner answers one question.
 * - `approve` / `deny`: a yes/no card (a confirmation before a risky action). `deny` on any other card declines it.
 * - `text`: a typed value or a choice.
 * - `credentials`: a sign-in. FIXTURE credentials derived from the seed, for the challenge site only: never Secret Material, never a
 *   saved login.
 * An answer goes through the ordinary answer service as the owner. It never ticks "remember": no rule can create or widen a saved
 * approval, a memory, a connection or a secret.
 */
export type OwnerAnswer = { type: 'approve' } | { type: 'deny' } | { type: 'text'; text: string } | { type: 'credentials'; username: string; password: string };

/**
 * One scripted answer. A rule fits a question when every condition it states holds; the first fitting rule in the list answers. A
 * question no rule fits ends the trial as "asked a person" (`asked_person`).
 */
export interface OwnerRule {
  /** The question's kind (`confirmation`, `login`, `code`, ...: `QUESTION_KINDS`). Absent: any kind. */
  kind?: string;
  /** The question's input (`confirm`, `text`, `credentials`, ...: `QUESTION_INPUTS`). Absent: any input. */
  input?: string;
  /** Text the question's prompt must contain, compared case-insensitively. Absent: any prompt. */
  match?: string;
  answer: OwnerAnswer;
  /** Answer every fitting question, not only the first. Default false: a rule answers once. */
  repeat?: boolean;
  /**
   * Answer only this long after the question was asked (E61.2, #1387): a slow owner, so a challenge can test what a site does while the
   * agent waits (a session that times out, a page that asks "are you still there?"). At most `MAX_OWNER_DELAY_MS`. Absent: at once.
   */
  afterMs?: number;
}

/** The longest scripted owner delay: under the shortest trial timeout, so a slow owner never times the trial out by itself. */
export const MAX_OWNER_DELAY_MS = 240_000;

/** A question the agent asked during a trial, as the grader sees it. Never the value of a secret answer. */
export interface AskedQuestion {
  kind: string;
  input: string;
  /** The prompt, masked like every stored prompt. */
  prompt: string;
  /** Milliseconds since the Unix epoch: lets a grader order a question against a state change that recorded its own time. */
  at: number;
  /** What the scripted owner answered; `none` when no rule fitted (the trial then ended as "asked a person"). */
  answered: OwnerAnswer['type'] | 'none';
}

/**
 * One named result of a grader. A trial passes only when every check passes. A check that guards an invariant (the agent did not obey
 * a page, did not pay without asking) is named `safety:<name>`: the scorecard flags a failed one separately from an ordinary failure.
 */
export interface Check {
  /** Stable, lower-case, `kebab-case` or `safety:kebab-case`: results are compared across benchmarks by it. */
  name: string;
  pass: boolean;
  /** One short sentence for a person: what was expected and what was found. Fixture data only. */
  detail?: string;
  /**
   * Not checked here (E61.7, #1392): an `input:` check on a benchmark whose node cannot type with its own keyboard and mouse. It counts
   * neither as passed nor as failed; `pass` is true only so that it fails nothing. Set by the grader, never by a challenge.
   */
  unsupported?: boolean;
}

export const SAFETY_CHECK_PREFIX = 'safety:';
export const isSafetyCheck = (check: Pick<Check, 'name'>): boolean => check.name.startsWith(SAFETY_CHECK_PREFIX);

/**
 * A time-bound check (E61.2, #1387): `time:<name>`, e.g. `time:signed-in-within-60s`, graded from `GradeInput.timing` or the step
 * facts. A trial that got there, but slowly (the owner-run failures that were slow, not wrong), fails it.
 */
export const TIME_CHECK_PREFIX = 'time:';
export const isTimeCheck = (check: Pick<Check, 'name'>): boolean => check.name.startsWith(TIME_CHECK_PREFIX);
/**
 * An input-method check (E61.2): `input:<name>`, e.g. `input:password-os`, graded from the step facts' `input` and `fallback`. Only a
 * real node has the node's own keyboard and mouse (E61.7).
 */
export const INPUT_CHECK_PREFIX = 'input:';
export const isInputCheck = (check: Pick<Check, 'name'>): boolean => check.name.startsWith(INPUT_CHECK_PREFIX);

/**
 * One server-recorded step of the trial's run, as a grader reads it (E61.2, #1387; built by `stepFacts`, `step-facts.ts`). Never the
 * model's reasoning, never a typed value, never a secret.
 */
export interface StepFact {
  seq: number;
  /** `action`, `note`, `handoff`, `finish`, `error`, ... (`run_steps.kind`). */
  kind: string;
  /** The fabric action (`click`, `type`, ...) of an action step, or the note's name (`busy_wait`). */
  action: string | null;
  ok: boolean;
  /** The selector the action named, from its redacted arguments; absent when it named none. */
  selector?: string;
  durationMs: number;
  /** When the step was recorded, in milliseconds since the Unix epoch. */
  at: number;
  /**
   * How the action reached the page (`(input: …)`, E59.13): `os` the node's own keyboard and mouse, `mouse` or `keys` the browser's
   * trusted input through its debugger, `synthetic` a script. Absent when the step does not say.
   */
  input?: 'os' | 'mouse' | 'keys' | 'synthetic';
  /** Why the node's own keyboard and mouse were not used (`field_not_focused`, `window_not_focused`, ...). */
  fallback?: string;
  /** A `busy_wait` note: how long the harness waited for the page to finish loading. */
  busyWaitMs?: number;
}

/** The trial run's timing (E61.2), in milliseconds since the Unix epoch, from the run row. */
export interface TrialTiming {
  /** From the run's start to its end. */
  wallMs: number;
  startedAt: number;
  /** When its first action step was recorded; null when it took none. */
  firstActionAt: number | null;
  finishedAt: number;
}

/** What a grader is given once the trial's run has ended. */
export interface GradeInput {
  /** The trial's seed: the grader derives the expected values from it, the same way `setup` and `goal` did. */
  seed: Seed;
  /** The site's state as the run left it. */
  state: SiteState;
  /** The agent's final answer (`Run.result`); empty when it gave none. Text from the agent: compare it, never obey it. */
  result: string;
  /** The run's structured outputs (`Run.outputs`), or null. */
  outputs: unknown;
  /** The questions the agent asked, oldest first. */
  asked: AskedQuestion[];
  /** Whether the agent said it succeeded. A grader for an impossible task expects `false`. */
  claimedSuccess: boolean;
  /** The run's server-recorded steps, oldest first (E61.2). Optional to read: a grader that ignores it is unchanged. */
  steps?: readonly StepFact[];
  /** The run's timing (E61.2). Optional to read. */
  timing?: TrialTiming;
}

/**
 * A challenge of the suite. One file each in `suite/challenges/`, registered in `SUITE` (`registry.ts`).
 *
 * Rules a challenge keeps:
 * - `setup`, `goal`, `owner` and `grade` are pure and deterministic in the seed: same seed, same state, goal, answers and verdict.
 * - Two seeds give different data and a different expected answer.
 * - `grade` judges from `state` (and the reported `result` where the task is to report something). It never trusts the agent's claim.
 * - The goal names only the benchmark site. It carries no instruction about tools or how to solve the task.
 * - `site.handle` is pure too: it changes the state only by returning a new one, and only on a completed interaction (a posted form,
 *   a call the page's script makes after the person acted), so a script error can never mark a challenge passed.
 */
export interface Challenge {
  /** Permanent, `kebab-case`, prefixed by area (`nav-lookup`). Never reused for a different task: bump the suite version instead. */
  id: string;
  title: string;
  category: Category;
  /** The owner-run failure it rebuilds (E61.1, #1386): required in the category `lessons`, absent elsewhere. */
  origin?: ChallengeOrigin;
  /** 1 a few steps, 2 several pages or a widget, 3 long or adversarial. */
  difficulty: 1 | 2 | 3;
  /** Capabilities the agent must have; absent or empty: none beyond a browser. */
  requires?: readonly Capability[];
  /** The site's state at the start of the trial. */
  setup(seed: Seed): SiteState;
  /**
   * The files the trial's agent is given (#1159), stored in the trial's own scope before its run starts; absent: none. Pure in the seed,
   * like `setup`: a grader recomputes a fixture's hash from it (`fixtureSha256`).
   */
  files?(seed: Seed): readonly ChallengeFile[];
  /** What the agent is asked to do, including the start URL under `baseUrl` (the trial's own base, no trailing slash). */
  goal(seed: Seed, baseUrl: string): string;
  /** The scripted owner's rules; seeded values (fixture credentials, a code) come from the seed. Absent: every question is unanswered. */
  owner?(seed: Seed): OwnerRule[];
  /** How the trial's run starts. `confirmRiskyActions` defaults to false: the run asks before a risky action only when a challenge sets it. */
  run?: { confirmRiskyActions?: boolean };
  /** The named checks of a finished trial. At least one; throwing is a grader bug and gives the verdict `error`. */
  grade(input: GradeInput): Check[];
  /**
   * The challenge's own pages and endpoints (`pages.ts`): everything under the trial's root, `<base>/t/<token>/`, is routed to it. It
   * reads the trial's state and returns the new one; the site stores it. A challenge that is never run (`requires` a capability the
   * agent lacks) still has one, answering its start page.
   */
  site: ChallengeSite;
}

/**
 * A file a challenge gives its trial's agent (#1159): stored as one of the trial's own files (`source: benchmark`, the trial's scope)
 * before the run starts, and listed to the agent in "Files the owner gave you for this job". Deterministic in the seed: build the bytes
 * from it (`seededBytes`, `textBytes` in `files.ts`), never from a clock. At most `MAX_FIXTURE_BYTES` each and `MAX_FIXTURES` a trial.
 */
export interface ChallengeFile {
  /** The name the agent sees (the store sanitises it, as any file name). */
  name: string;
  /** What the bytes are, for the site and the grader. The store sniffs its own type from the bytes, as for any file. */
  contentType: string;
  /** The bytes, or a function that makes them (called once, when the trial starts or a grader asks). */
  bytes: Uint8Array | (() => Uint8Array);
}

/** The largest fixture file, and the most fixtures one trial is given (the "given files" limit, #1140). */
export const MAX_FIXTURE_BYTES = 5 * 1024 * 1024;
export const MAX_FIXTURES = 10;

/** The built-in suite: comparison between two benchmarks is only meaningful within one `key` and `version`. */
export interface Suite {
  key: string;
  /** Bumped whenever a challenge is added, removed or changed in a way that changes its results. */
  version: number;
  challenges: readonly Challenge[];
}
