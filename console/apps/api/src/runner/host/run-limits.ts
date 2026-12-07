// The opt-ins a run is held to: its allowed sites, and whether a risky step asks first. Read here and nowhere else, so the browser
// session (`browser-session.ts`) and the gates' context (`build-context.ts`) cannot disagree.
//
//   a task's run        the task's `allowedDomains` and `confirmRiskyActions`
//   a chat's run        the chat's
//   an ad-hoc run       none
//   a benchmark trial   `runs.context.benchmark` (E44.3, #741; docs/decisions/benchmark.md): a trial has no task and no chat
//
// The benchmark entry is read ONLY for a run whose trigger is `benchmark`, and only the server creates one (`benchmark/benchmark-run-starter.ts`:
// no route takes a trigger or a context from a request body; `test/benchmark-run-limits.spec.ts` scans for it). For every other run this is the
// expression the two call sites had before, so nothing about them changes. A benchmark run whose context is missing or unreadable is allowed
// no site at all: the entry can narrow a run, never widen one.
import { NO_SITE } from '@marinoscar/hexactra-browser-agent/policy';

export interface RunLimits {
  /** Empty: any site. */
  allowedDomains: string[];
  confirmRiskyActions: boolean;
}

/** What the limits are read from on the run row. */
export interface LimitedRun {
  trigger?: string | null;
  context?: unknown;
  task?: { allowedDomains: string[]; confirmRiskyActions?: boolean } | null;
  conversation?: { allowedDomains: string[]; confirmRiskyActions?: boolean } | null;
}

/** The trigger of a benchmark's trial run (`benchmark/benchmark.constants.ts`, `BENCHMARK_RUN_TRIGGER`). */
const BENCHMARK_TRIGGER = 'benchmark';

/** `runs.context` of a trial run. Ids and the two limits: no token, no seed, no answer. */
export interface BenchmarkRunContext {
  benchmark: { benchmarkId: string; trialId: string; allowedDomains: string[]; confirmRiskyActions: boolean; useLearned?: boolean; captureRounds?: boolean; agentMode?: BenchmarkTrialAgentMode };
}

/**
 * A trial's agent mode (E62.17, #1460): written by the run starter only for an arm whose mode, frozen in the benchmark's config when it was
 * created, is the decision model. Absent: the trial runs Standard, as every trial did before.
 */
export interface BenchmarkTrialAgentMode {
  mode: 'decision_model';
  /** Where the arm's mode came from: the policy's setting or the user's default. */
  source: 'policy' | 'user';
}

/** The context the benchmark's run starter writes. A trial without a site to visit cannot be made. */
export function benchmarkRunContext(v: BenchmarkRunContext['benchmark']): BenchmarkRunContext {
  const allowedDomains = v.allowedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (allowedDomains.length === 0) throw new Error('A benchmark run needs the challenge site as its allowed site');
  // E56.2: written only when asked, so a trial of an isolated benchmark carries the same context as before.
  return { benchmark: { benchmarkId: v.benchmarkId, trialId: v.trialId, allowedDomains, confirmRiskyActions: v.confirmRiskyActions === true, ...(v.useLearned === true ? { useLearned: true } : {}), ...(v.captureRounds === true ? { captureRounds: true } : {}), ...(v.agentMode?.mode === 'decision_model' ? { agentMode: { mode: 'decision_model' as const, source: v.agentMode.source === 'user' ? ('user' as const) : ('policy' as const) } } : {}) } };
}

/** The limits of a benchmark trial run, or null for any other run. Fails closed: no readable site list means no site. */
export function benchmarkLimits(run: Pick<LimitedRun, 'trigger' | 'context'>): RunLimits | null {
  if (run.trigger !== BENCHMARK_TRIGGER) return null;
  const entry = run.context && typeof run.context === 'object' ? (run.context as { benchmark?: unknown }).benchmark : null;
  const b = entry && typeof entry === 'object' ? (entry as { allowedDomains?: unknown; confirmRiskyActions?: unknown }) : {};
  const domains = Array.isArray(b.allowedDomains) ? b.allowedDomains.filter((d): d is string => typeof d === 'string' && d.trim() !== '') : [];
  return { allowedDomains: domains.length > 0 ? domains : [NO_SITE], confirmRiskyActions: b.confirmRiskyActions === true };
}

/**
 * A benchmark trial runs isolated (E56.1, #1122): it is a measurement of the agent and its policy, not the owner's work, so it reads
 * nothing the owner's account learned or connected and writes nothing back. No connections, no web search, no memories, no skills, no
 * Knowledge Graph (site notes, procedures, capture), no memory or save-login proposals. The one exception to the rule that a tool set up
 * and switched on is always available (AGENTS.md, E50.17). Read ONLY for a server-created `trigger: benchmark` run, like the limits;
 * every other run is unchanged. Isolation only narrows a run.
 */
export function benchmarkIsolated(run: Pick<LimitedRun, 'trigger'>): boolean {
  return run.trigger === BENCHMARK_TRIGGER;
}

/**
 * Whether an isolated benchmark trial may READ what its owner's account learned (E56.2, #1123): the Knowledge Graph's active site notes and
 * saved procedures, to measure the Knowledge Graph. Only when its benchmark asked for it; never connections, web search, memories or skills,
 * and never a write (no capture, no proposal, no ledger or "offered" row).
 */
export function benchmarkReadsLearned(run: Pick<LimitedRun, 'trigger' | 'context'>): boolean {
  if (run.trigger !== BENCHMARK_TRIGGER) return false;
  const entry = run.context && typeof run.context === 'object' ? (run.context as { benchmark?: unknown }).benchmark : null;
  return Boolean(entry && typeof entry === 'object' && (entry as { useLearned?: unknown }).useLearned === true);
}

/**
 * Whether an isolated benchmark trial keeps the masked round record (E62.3, #1398): only when its benchmark asked for it (`captureRounds` in
 * the trial's context, written by the server's run starter), never from the owner's own switch. The record is the trial's own rows,
 * deleted with its run; it reads nothing of the owner's.
 */
export function benchmarkCapturesRounds(run: Pick<LimitedRun, 'trigger' | 'context'>): boolean {
  if (run.trigger !== BENCHMARK_TRIGGER) return false;
  const entry = run.context && typeof run.context === 'object' ? (run.context as { benchmark?: unknown }).benchmark : null;
  return Boolean(entry && typeof entry === 'object' && (entry as { captureRounds?: unknown }).captureRounds === true);
}

/**
 * The agent mode of a benchmark trial (E62.17, #1460): the decision model only when the trial's context, written by the server's run
 * starter from the benchmark's frozen config, says so; null for any other trial and for every run that is not a benchmark trial. Never read
 * from the owner's settings: `policy-snapshot.ts` reads this, and nothing else, for an isolated trial.
 */
export function benchmarkAgentMode(run: Pick<LimitedRun, 'trigger' | 'context'>): BenchmarkTrialAgentMode | null {
  if (run.trigger !== BENCHMARK_TRIGGER) return null;
  const entry = run.context && typeof run.context === 'object' ? (run.context as { benchmark?: unknown }).benchmark : null;
  const mode = entry && typeof entry === 'object' ? (entry as { agentMode?: unknown }).agentMode : null;
  if (!mode || typeof mode !== 'object' || (mode as { mode?: unknown }).mode !== 'decision_model') return null;
  return { mode: 'decision_model', source: (mode as { source?: unknown }).source === 'user' ? 'user' : 'policy' };
}

/** The run's own limits (an AI app's limits narrow them further, where they are used). */
export function runLimits(run: LimitedRun): RunLimits {
  return (
    benchmarkLimits(run) ?? {
      allowedDomains: run.task?.allowedDomains ?? run.conversation?.allowedDomains ?? [],
      confirmRiskyActions: run.task?.confirmRiskyActions ?? run.conversation?.confirmRiskyActions ?? false,
    }
  );
}
