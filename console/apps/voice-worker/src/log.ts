// The worker's log (E64.9, #1512): one JSON line per entry, a closed code and counts only. Never a number, a transcript, a key, a
// token, a secret's label or value, an address or a provider's message: the fields accept only numbers, booleans and closed tokens
// (lower-case snake case, at most 40 characters). Anything else is dropped before it is written.

export type LogLevel = 'info' | 'warn' | 'error';
export type LogFields = Readonly<Record<string, number | boolean | string | null | undefined>>;

export interface Logger {
  log(level: LogLevel, code: string, fields?: LogFields): void;
}

const CODE = /^[a-z][a-z0-9_]{0,59}$/;
const TOKEN = /^[a-z][a-z0-9_]{0,39}$/;

/** The fields as written: numbers, booleans, null and closed tokens; anything else is dropped. */
export function cleanFields(fields: LogFields = {}): Record<string, number | boolean | string | null> {
  const out: Record<string, number | boolean | string | null> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!TOKEN.test(k)) continue;
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
    else if (typeof v === 'string' && TOKEN.test(v)) out[k] = v;
  }
  return out;
}

/** Writes to a function (stdout by default). */
export class JsonLogger implements Logger {
  constructor(private readonly write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)) {}

  log(level: LogLevel, code: string, fields?: LogFields): void {
    this.write(JSON.stringify({ at: new Date().toISOString(), level, code: CODE.test(code) ? code : 'invalid_code', ...cleanFields(fields) }));
  }
}

/** Keeps every line (tests grep it). */
export class MemoryLogger implements Logger {
  readonly lines: string[] = [];
  private readonly inner = new JsonLogger((line) => this.lines.push(line));

  log(level: LogLevel, code: string, fields?: LogFields): void {
    this.inner.log(level, code, fields);
  }
}
