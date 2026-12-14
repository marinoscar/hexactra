// SPIKE (E64.3, #1506). Not product code; nothing imports it. The brief of one spike call, the owner-only number allowlist, the
// environment check and the keypad digits. Pure: no network, no LiveKit import, so `node --test` runs without `npm install`.

export type SpikeLanguage = 'en' | 'es';

/** What one spike call may use. A small cut of the product's `CallBrief` (decision record §5); E64.9 (#1512) lifts the shape. */
export interface SpikeBrief {
  /** E.164, `+1` only. Must be on `SPIKE_ALLOWED_NUMBERS`. */
  to: string;
  language: SpikeLanguage;
  /** What the call is for, at most 1000 characters. */
  goal: string;
  /** Longest call, minutes (the spike's own guard; the provider's `maxCallDuration` is set from it too). */
  maxMinutes: number;
}

/** Every key comes from the environment; the spike refuses to start without all of them. Values are never printed. */
export const REQUIRED_ENV = [
  'TELNYX_API_KEY',
  'LIVEKIT_URL',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'LIVEKIT_SIP_TRUNK_ID',
  'OPENAI_API_KEY',
  'SPIKE_ALLOWED_NUMBERS',
] as const;
export type RequiredEnv = (typeof REQUIRED_ENV)[number];
export type SpikeEnv = Record<RequiredEnv, string>;

export class SpikeRefusal extends Error {
  readonly code: 'ENV_MISSING' | 'NUMBER_INVALID' | 'NUMBER_NOT_ALLOWED' | 'ARGS_INVALID';
  constructor(code: SpikeRefusal['code'], message: string) {
    super(message);
    this.code = code;
    this.name = 'SpikeRefusal';
  }
}

/** The environment, or a refusal naming the missing variables (names only, never a value). */
export function requireEnv(env: NodeJS.ProcessEnv): SpikeEnv {
  const missing = REQUIRED_ENV.filter((k) => !env[k] || env[k]!.trim() === '');
  if (missing.length > 0) throw new SpikeRefusal('ENV_MISSING', `missing environment variables: ${missing.join(', ')}`);
  return Object.fromEntries(REQUIRED_ENV.map((k) => [k, env[k]!.trim()])) as SpikeEnv;
}

const US_E164 = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

/** A US number in E.164 (`+1NXXNXXXXXX`), else a refusal. Separators are removed first; nothing else is guessed. */
export function parseUsNumber(raw: string): string {
  const n = raw.replace(/[\s().-]/g, '');
  if (!US_E164.test(n)) throw new SpikeRefusal('NUMBER_INVALID', 'the number must be a US number in E.164, for example +1NXXNXXXXXX');
  // Short codes such as 911 and 988 already fail the shape above; an N11 area code and premium rate are refused too.
  const area = n.slice(2, 5);
  if (/^[2-9]11$/.test(area) || area === '900' || area === '976') {
    throw new SpikeRefusal('NUMBER_INVALID', 'emergency, N11 and premium-rate numbers are refused');
  }
  return n;
}

/** `SPIKE_ALLOWED_NUMBERS`: comma-separated E.164 numbers (the owner's own phones and test lines). An empty list allows nothing. */
export function parseAllowlist(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? '').split(',')) {
    const t = part.trim();
    if (t === '') continue;
    out.add(parseUsNumber(t));
  }
  return out;
}

/** The number to dial, only if it is on the allowlist. */
export function checkAllowed(rawTo: string, allowlist: Set<string>): string {
  const to = parseUsNumber(rawTo);
  if (!allowlist.has(to)) throw new SpikeRefusal('NUMBER_NOT_ALLOWED', `${maskNumber(to)} is not on SPIKE_ALLOWED_NUMBERS`);
  return to;
}

/** `(•••) •••-0199`: what the spike prints for a number. A full number never reaches the output. */
export function maskNumber(e164: string): string {
  return `(•••) •••-${e164.slice(-4)}`;
}

/** LiveKit's SIP DTMF codes: 0–9 are themselves, `*` is 10, `#` is 11. At most 32 digits, `0-9*#` only (decision record §4). */
export function dtmfCodes(digits: string): Array<{ code: number; digit: string }> {
  if (!/^[0-9*#]{1,32}$/.test(digits)) throw new SpikeRefusal('ARGS_INVALID', 'digits must be 1 to 32 of 0-9 * #');
  return [...digits].map((d) => ({ code: d === '*' ? 10 : d === '#' ? 11 : Number(d), digit: d }));
}

export type MeasureKind = 'menu' | 'dtmf' | 'spam' | 'stop';

export interface CliArgs {
  brief: Omit<SpikeBrief, 'to'> & { to: string };
  measure: MeasureKind | null;
  /** For `--measure dtmf|spam|stop`: how many calls. */
  count: number | null;
  /** For `--measure stop`: seconds after the answer before the stop signal. */
  stopAfterS: number;
}

/** `--to <E.164> --language en|es --goal "..." [--max-minutes N] [--measure menu|dtmf|spam|stop] [--count N] [--stop-after S]`. */
export function parseArgs(argv: readonly string[]): CliArgs {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new SpikeRefusal('ARGS_INVALID', `unexpected argument: ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new SpikeRefusal('ARGS_INVALID', `${a} needs a value`);
    flags.set(a.slice(2), v);
    i++;
  }
  const known = new Set(['to', 'language', 'goal', 'max-minutes', 'measure', 'count', 'stop-after']);
  for (const k of flags.keys()) if (!known.has(k)) throw new SpikeRefusal('ARGS_INVALID', `unknown flag --${k}`);

  const measure = (flags.get('measure') ?? null) as MeasureKind | null;
  if (measure !== null && !['menu', 'dtmf', 'spam', 'stop'].includes(measure)) {
    throw new SpikeRefusal('ARGS_INVALID', '--measure is one of menu, dtmf, spam, stop');
  }
  const to = flags.get('to');
  if (!to) throw new SpikeRefusal('ARGS_INVALID', '--to is required');
  const language = flags.get('language') ?? 'en';
  if (language !== 'en' && language !== 'es') throw new SpikeRefusal('ARGS_INVALID', '--language is en or es');
  const goal = flags.get('goal') ?? (measure ? defaultMeasureGoal(measure, language) : undefined);
  if (!goal) throw new SpikeRefusal('ARGS_INVALID', '--goal is required');
  if (goal.length > 1000) throw new SpikeRefusal('ARGS_INVALID', '--goal is at most 1000 characters');
  const maxMinutes = positiveNumber(flags.get('max-minutes') ?? (measure === 'menu' ? '8' : '5'), '--max-minutes');
  const count = flags.has('count') ? positiveNumber(flags.get('count')!, '--count') : null;
  const stopAfterS = positiveNumber(flags.get('stop-after') ?? '8', '--stop-after');
  return { brief: { to, language, goal, maxMinutes }, measure, count, stopAfterS };
}

function positiveNumber(v: string, name: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new SpikeRefusal('ARGS_INVALID', `${name} must be a positive number`);
  return n;
}

/** The goal each measurement uses when the owner gives none. The test line is the owner's own (README, "Questions 3–8"). */
export function defaultMeasureGoal(kind: MeasureKind, language: SpikeLanguage): string {
  const es = language === 'es';
  switch (kind) {
    case 'menu':
      return es
        ? 'Llama a la línea de prueba. Sigue el menú: elige ventas y luego soporte. Espera en silencio mientras suena la música de espera. Cuando conteste una persona, pide el horario de atención y termina la llamada.'
        : 'Call the test line. Follow the menu: choose sales, then support. Wait quietly while hold music plays. When a person answers, ask for the opening hours and end the call.';
    case 'dtmf':
      return es
        ? 'Cuando la grabación te pida un número, márcalo con el teclado (send_dtmf) y termina la llamada.'
        : 'When the recording asks you for a number, enter it on the keypad (send_dtmf), then end the call.';
    case 'spam':
      return es ? 'Saluda, di que es una llamada de prueba de Hexactra y termina la llamada.' : 'Say hello, say this is a Hexactra test call, and end the call.';
    case 'stop':
      return es ? 'Saluda y conversa hasta que la llamada se corte.' : 'Say hello and keep talking until the call is cut.';
  }
}
