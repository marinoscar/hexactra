// Human-facing text must match the steps (E59.11, #1317). In run 780bf6ed the owner was told the agent "reloaded it and tried again with
// real typing and a real click"; the steps show no reload and no retyping. This is the deterministic check behind every question the run
// asks a person: a text that says the run did something again (reloaded, restarted, typed again, clicked again, tried again) is checked
// against the run's own recorded steps (action names and their targets, server-recorded; never `reasoning`, never a model). A claim with no
// step behind it is refused back to the model with the reason. Pure: no I/O.
import { clip } from './text';

/** An action a human-facing text can claim the run did again. */
export type ClaimedAction = 'reload' | 'restart' | 'retype' | 'reclick' | 'retry';

/** What the check reads of a recorded step (a `StoredStep` fits). Arguments are the redacted ones the store keeps. */
export interface StepFact {
  kind: string;
  action: string | null;
  args?: unknown;
  ok: boolean;
  phase?: string;
  summary?: string;
}

/** The words of each claim: past tense or perfect only ("I will reload" claims nothing). */
const CLAIMS: readonly (readonly [ClaimedAction, RegExp])[] = [
  ['reload', /\b(?:re-?loaded|refreshed)\b/gi],
  ['restart', /\brestarted\b/gi],
  ['retype', /\b(?:re-?typed|re-?entered|(?:typed|entered|filled)(?:\s+(?:in|it|them|the|that|this|your|their|its|[a-z]+(?:name|word|code|field|details)s?)){0,3}\s+(?:again|once more))\b/gi],
  ['reclick', /\b(?:re-?clicked|re-?submitted|(?:clicked|pressed|submitted)(?:\s+[\w"'#-]+){0,3}\s+(?:again|once more))\b/gi],
  ['retry', /\b(?:retried|tried(?:\s+\w+){0,2}\s+(?:again|once more)|made another attempt)\b/gi],
];

/** A claim said in the negative ("did not reload", "never retried", "without typing it again") claims nothing. */
const NEGATED = /\b(?:not|never|no|without|didn't|hasn't|haven't|wasn't|couldn't|cannot|can't)\b[^.;:!?]{0,24}$/i;

/** The actions a text claims the run did, in a fixed order, each once. */
export function claimedActions(text: string): ClaimedAction[] {
  const found = new Set<ClaimedAction>();
  for (const [claim, re] of CLAIMS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (!NEGATED.test(text.slice(Math.max(0, m.index - 40), m.index))) {
        found.add(claim);
        break;
      }
    }
  }
  return CLAIMS.map(([c]) => c).filter((c) => found.has(c));
}

const TYPING = new Set(['type', 'type_text', 'type_keys', 'type_handoff_secret', 'type_secret', 'sign_in_with_saved_login', 'fill_from_identity', 'type_saved_code']);
const CLICKING = new Set(['click', 'click_at', 'click_mark', 'double_click', 'press']);
const RELOADING = new Set(['reload', 'refresh']);

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** The thing a typing or click step acted on: its selector, its field, its mark or its point; null when the row does not say. */
function targetOf(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const a = args as Record<string, unknown>;
  const field = str(a.selector) ?? str(a.password_selector) ?? str(a.username_selector) ?? str(a.key);
  if (field) return field;
  if (typeof a.mark === 'number') return `mark:${a.mark}`;
  if (typeof a.x === 'number' && typeof a.y === 'number') return `at:${Math.round(a.x / 10)},${Math.round(a.y / 10)}`;
  return null;
}

/** What the recorded steps show the run did again. Only steps carried out (`ok`, not an open intent) count. */
export function stepEvidence(steps: readonly StepFact[]): Set<ClaimedAction> {
  const shown = new Set<ClaimedAction>();
  let navigations = 0;
  const typed = new Set<string>();
  const clicked = new Set<string>();
  let restartedMidRun = false;
  for (const s of steps) {
    if (!s.ok || s.phase === 'intent' || s.phase === 'unknown' || !s.action) continue;
    const a = s.action;
    if (RELOADING.has(a)) shown.add('reload');
    // A restart in the middle of the run (E59.11) opens the page again; the fresh start before the run (E40.5) is a restart only when it did one.
    if (a === 'browser_restart') {
      shown.add('reload');
      shown.add('restart');
      restartedMidRun = true;
    }
    if (a === 'fresh_start' && /^Started with a fresh browser/.test(s.summary ?? '')) shown.add('restart');
    if (a === 'navigate' && ++navigations >= 2) shown.add('reload');
    const target = targetOf(s.args);
    // The harness's own retype of a saved login (E58.22) says so in its arguments.
    if (TYPING.has(a) && s.args && typeof s.args === 'object' && (s.args as Record<string, unknown>).retry === true) shown.add('retype');
    if (TYPING.has(a) && target) {
      const k = `${a === 'sign_in_with_saved_login' ? 'login' : 'type'}|${target}`;
      if (typed.has(k)) shown.add('retype');
      typed.add(k);
    }
    if (CLICKING.has(a) && target) {
      const k = `${a}|${target}`;
      if (clicked.has(k)) shown.add('reclick');
      clicked.add(k);
    }
  }
  // Trying again is any of the others (the fresh start before the run is not a second try).
  if (shown.has('reload') || shown.has('retype') || shown.has('reclick') || restartedMidRun) shown.add('retry');
  return shown;
}

/** The claims of `text` that no recorded step backs. Empty: the text may be shown to a person. */
export function unbackedClaims(text: string, steps: readonly StepFact[]): ClaimedAction[] {
  const claims = claimedActions(text);
  if (claims.length === 0) return [];
  const shown = stepEvidence(steps);
  return claims.filter((c) => !shown.has(c));
}

const CLAIM_WORDS: Record<ClaimedAction, string> = {
  reload: 'reloaded the page',
  restart: 'restarted the browser',
  retype: 'typed something again',
  reclick: 'clicked or submitted again',
  retry: 'tried again',
};

/** The trace's summary of a refused question. */
export function claimNoteSummary(claims: readonly ClaimedAction[]): string {
  return clip(`Not asked: the question said the run ${claims.map((c) => CLAIM_WORDS[c]).join(', ')}, and no step shows it`, 300);
}

/** What the model reads instead of the question it asked. */
export function claimRefusalText(claims: readonly ClaimedAction[]): string {
  return (
    `Not asked: your question says the run ${claims.map((c) => CLAIM_WORDS[c]).join(' and ')}, but the run's steps show no such action. ` +
    'A person must only be told what the steps show. Either do it first (with the tools) or remove it from the question, then ask again.'
  );
}
