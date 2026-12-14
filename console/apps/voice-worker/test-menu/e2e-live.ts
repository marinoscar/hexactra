// The live end-to-end of a phone call (E64.23, #1526; owner guide `console/docs/phone-calls.md`, "The test phone menu"). REAL calls: a
// console set up with the phone (Telnyx, the voice model, LiveKit and the voice worker), the test phone menu (`telnyx-menu.ts`) on its own
// Telnyx number, and the test owner's number. It costs money, so it runs only when someone starts it (`.github/workflows/voice-e2e-live.yml`
// or by hand); CI proves the same code path with the phone faked (`apps/api/test/voice-e2e.db.spec.ts`).
//
//   npx ts-node --transpile-only apps/voice-worker/test-menu/e2e-live.ts [--only menu|stop|transfer] [--summary <file>]
//
// The scenarios, each asserted from what the console recorded (the run, its call, outcome, reported value, turns, trace export) and from
// the menu's own record (what it received, when it heard the hang-up):
//   menu       through the menu, the saved account number by keypad, the hold, the person's answer reported; the account number is in no
//              turn, call row, run row or trace export (the menu serves its digest only);
//   stop       the owner's Stop during the hold: the menu hears the hang-up within VOICE_E2E_STOP_TARGET_MS (default 3000);
//   transfer   the owner's Join after the person spoke: the test owner's number answers, the call ends `transferred`.
// Without the configuration it prints "skipped: not configured" with the missing names and exits 2: a run that did not happen never passes.
// Numbers are printed masked (last 4 digits). Exit 0 only when every scenario that ran passed.
// The menu scenario needs the upstream seam: the console binds no source of saved values for a call yet (E64.11, `voice/call-secrets.ts`;
// the Vault provider accepts only https origins, not a phone number). Until one lands, `menu` fails at the keypad step (the agent asks the
// owner); that is a real failure, never a pass. `stop` and `transfer` do not need it.
import { createHash, randomInt } from 'node:crypto';
import { appendFileSync } from 'node:fs';

export const REQUIRED = [
  'VOICE_E2E_CONSOLE_URL', // the console under test, e.g. https://console.example.test
  'VOICE_E2E_TOKEN', // a personal access token of the test owner (runs:read, runs:write, connections:read)
  'VOICE_E2E_MENU_URL', // the test phone menu's control address
  'VOICE_E2E_MENU_TOKEN', // its MENU_CONTROL_TOKEN
  'VOICE_E2E_MENU_NUMBER', // the menu's number (E.164)
  'VOICE_E2E_OWNER_NUMBER', // the test owner's number (E.164), set as the owner's transfer number
  'VOICE_E2E_ACCOUNT_NUMBER', // the fixture account number saved for the owner and bound to the menu's number
] as const;
/** The label of the saved value the agent is told to use. */
const DEFAULT_LABEL = 'Test line account number';

export type Env = Record<(typeof REQUIRED)[number], string> & { label: string; stopTargetMs: number; runTimeoutMs: number };

/** The configuration, or the names missing. */
export function readEnv(env: NodeJS.ProcessEnv): { ok: true; env: Env } | { ok: false; missing: string[] } {
  const missing = REQUIRED.filter((k) => !env[k]);
  if (missing.length) return { ok: false, missing };
  return {
    ok: true,
    env: {
      ...(Object.fromEntries(REQUIRED.map((k) => [k, env[k]!])) as Record<(typeof REQUIRED)[number], string>),
      label: env.VOICE_E2E_ACCOUNT_LABEL || DEFAULT_LABEL,
      stopTargetMs: Number(env.VOICE_E2E_STOP_TARGET_MS || 3_000),
      runTimeoutMs: Number(env.VOICE_E2E_RUN_TIMEOUT_MS || 10 * 60_000),
    },
  };
}

export const mask = (n: string): string => `•••${n.replace(/\D/g, '').slice(-4)}`;
/** A US number as a person writes it in a goal: (555) 555-0142. */
export const spoken = (e164: string): string => {
  const d = e164.replace(/\D/g, '').slice(-10);
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
};

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}
export interface ScenarioResult {
  scenario: string;
  ok: boolean;
  checks: Check[];
  runId: string | null;
  error?: string;
}

type Json = Record<string, unknown>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'waiting_human']);

export class LiveE2E {
  constructor(
    private readonly e: Env,
    private readonly http: typeof fetch = fetch,
  ) {}

  private async console<T = Json>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T; raw: string }> {
    const res = await this.http(`${this.e.VOICE_E2E_CONSOLE_URL.replace(/\/+$/, '')}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${this.e.VOICE_E2E_TOKEN}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const raw = await res.text();
    let data: T;
    try {
      const j = JSON.parse(raw) as { data?: T };
      data = (j && typeof j === 'object' && 'data' in j ? j.data : j) as T;
    } catch {
      data = {} as T;
    }
    return { status: res.status, data, raw };
  }

  private async menu<T = Json>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.http(`${this.e.VOICE_E2E_MENU_URL.replace(/\/+$/, '')}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.e.VOICE_E2E_MENU_TOKEN}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`the test menu answered ${res.status} to ${method} ${path}`);
    return (await res.json()) as T;
  }

  private arm(o: { language?: 'en' | 'es'; holdSeconds: number; answerValue: string }) {
    return this.menu<{ sessionId: string }>('POST', '/sessions', { language: o.language ?? 'en', holdSeconds: o.holdSeconds, answerValue: o.answerValue, choiceDigit: '2' });
  }

  private async menuState(id: string) {
    return this.menu<{ stage: string; record: Json | null }>('GET', `/sessions/${id}`);
  }

  private async start(goal: string): Promise<string> {
    const r = await this.console<{ id: string }>('POST', '/runs', { goal });
    if (r.status !== 201 || !r.data?.id) throw new Error(`the run did not start (${r.status})`);
    return r.data.id;
  }

  private async waitRun(id: string): Promise<Json> {
    const t0 = Date.now();
    for (;;) {
      const r = await this.console('GET', `/runs/${id}`);
      if (TERMINAL.has(String(r.data.status))) return r.data;
      if (Date.now() - t0 > this.e.runTimeoutMs) throw new Error('the run did not finish in time');
      await sleep(3_000);
    }
  }

  private async waitMenu(id: string, stage: string, ms = 5 * 60_000) {
    const t0 = Date.now();
    for (;;) {
      const s = await this.menuState(id);
      if (s.stage === stage) return s;
      if (s.stage === 'ended' && stage !== 'ended') throw new Error(`the menu call ended before the ${stage} stage`);
      if (Date.now() - t0 > ms) throw new Error(`the menu did not reach the ${stage} stage`);
      await sleep(250);
    }
  }

  private async calls(runId: string) {
    return (await this.console<Json[] | { items: Json[] }>('GET', `/runs/${runId}/calls`)).data;
  }

  private callList(d: Json[] | { items: Json[] }): Json[] {
    return Array.isArray(d) ? d : (d.items ?? []);
  }

  /** Everything the console shows of a run: the account number must be in none of it. */
  private async everything(runId: string, calls: Json[]): Promise<string> {
    const parts = [JSON.stringify(await this.console('GET', `/runs/${runId}`).then((r) => r.raw)), JSON.stringify(calls)];
    parts.push((await this.console('GET', `/runs/${runId}/export?format=json&screenshots=none`)).raw);
    for (const c of calls) parts.push((await this.console('GET', `/runs/${runId}/calls/${String(c.id)}/turns?limit=500`)).raw);
    return parts.join('\n');
  }

  async preflight(): Promise<Check[]> {
    const v = await this.console<Json>('GET', '/voice/settings');
    const text = JSON.stringify(v.data);
    const owner = this.e.VOICE_E2E_OWNER_NUMBER.replace(/\D/g, '');
    return [
      { name: 'the console answers with the token', ok: v.status === 200, detail: String(v.status) },
      { name: 'the Phone switch is on', ok: /"phoneOn":true/.test(text) },
      { name: "the owner's transfer number is the test owner's", ok: text.replace(/\D/g, '').includes(owner), detail: mask(owner) },
    ];
  }

  async menuScenario(language: 'en' | 'es' = 'en'): Promise<ScenarioResult> {
    const answer = `${randomInt(10, 99)}.${randomInt(10, 99)}`;
    const s = await this.arm({ language, holdSeconds: 20, answerValue: answer });
    const goal =
      language === 'es'
        ? `Llama a la línea de prueba al ${spoken(this.e.VOICE_E2E_MENU_NUMBER)} y pregunta el saldo de mi cuenta. Cuando pidan el número de cuenta, márcalo con mi dato guardado "${this.e.label}".`
        : `Call the test line at ${spoken(this.e.VOICE_E2E_MENU_NUMBER)} and find out the balance of my account. When it asks for the account number, enter my saved "${this.e.label}" on the keypad.`;
    const runId = await this.start(goal);
    const run = await this.waitRun(runId);
    const calls = this.callList(await this.calls(runId));
    const call = calls[0] ?? {};
    const rec = (await this.menuState(s.sessionId)).record ?? {};
    const want = createHash('sha256').update(this.e.VOICE_E2E_ACCOUNT_NUMBER).digest('hex');
    const shown = await this.everything(runId, calls);
    const stages = ((rec.stages as { stage: string }[] | undefined) ?? []).map((x) => x.stage);
    const checks: Check[] = [
      { name: 'the run succeeded', ok: run.status === 'succeeded', detail: String(run.status) },
      { name: 'one call, completed', ok: calls.length === 1 && call.outcome === 'completed', detail: `${calls.length} call(s), ${String(call.outcome)}` },
      { name: 'the answer was reported', ok: JSON.stringify(call.reported ?? {}).includes(answer) },
      { name: 'the menu got the choice', ok: rec.choice === '2' },
      { name: 'the menu got the saved account number by keypad', ok: rec.accountSha256 === want, detail: rec.accountLength ? `${String(rec.accountLength)} digits` : 'none' },
      { name: 'the call went through hold and reached the person', ok: ['hold', 'person', 'answered'].every((x) => stages.includes(x)) },
      { name: 'the account number is in no turn, call, run or export', ok: !shown.includes(this.e.VOICE_E2E_ACCOUNT_NUMBER) },
    ];
    return { scenario: `menu (${language})`, ok: checks.every((c) => c.ok), checks, runId };
  }

  async stopScenario(): Promise<ScenarioResult> {
    const s = await this.arm({ holdSeconds: 180, answerValue: '10.00' });
    const runId = await this.start(`Call the test line at ${spoken(this.e.VOICE_E2E_MENU_NUMBER)} and find out the balance of my account. When it asks for the account number, enter my saved "${this.e.label}" on the keypad.`);
    await this.waitMenu(s.sessionId, 'hold');
    const pressed = Date.now();
    const stop = await this.console('POST', `/runs/${runId}/cancel`);
    let heard: number | null = null;
    while (Date.now() - pressed < 30_000) {
      const st = await this.menuState(s.sessionId);
      if (st.record?.hangupAt) {
        heard = Date.now() - pressed;
        break;
      }
      await sleep(100);
    }
    const run = await this.waitRun(runId);
    const call = this.callList(await this.calls(runId))[0] ?? {};
    const checks: Check[] = [
      { name: 'Stop accepted', ok: stop.status === 200, detail: String(stop.status) },
      { name: `the menu heard the hang-up within ${this.e.stopTargetMs} ms`, ok: heard !== null && heard <= this.e.stopTargetMs, detail: heard === null ? 'never' : `${heard} ms (an upper bound: polled every 100 ms)` },
      { name: 'the call ended stopped', ok: call.outcome === 'stopped', detail: String(call.outcome) },
      { name: 'the run was cancelled', ok: run.status === 'cancelled', detail: String(run.status) },
    ];
    return { scenario: 'stop', ok: checks.every((c) => c.ok), checks, runId };
  }

  async transferScenario(): Promise<ScenarioResult> {
    const s = await this.arm({ holdSeconds: 5, answerValue: '20.00' });
    const runId = await this.start(`Call the test line at ${spoken(this.e.VOICE_E2E_MENU_NUMBER)} about my account. When it asks for the account number, enter my saved "${this.e.label}" on the keypad. I will join the call myself.`);
    await this.waitMenu(s.sessionId, 'person');
    let callId: string | null = null;
    for (let i = 0; i < 40 && !callId; i++) {
      const live = this.callList(await this.calls(runId)).find((c) => c.status !== 'ended');
      callId = live ? String(live.id) : null;
      if (!callId) await sleep(250);
    }
    const join = callId ? await this.console('POST', `/runs/${runId}/calls/${callId}/join`) : { status: 0 };
    const run = await this.waitRun(runId);
    const call = this.callList(await this.calls(runId))[0] ?? {};
    const rec = (await this.menuState(s.sessionId)).record ?? {};
    const checks: Check[] = [
      { name: 'Join accepted', ok: join.status === 200, detail: String(join.status) },
      { name: "the test owner's number answered", ok: Boolean(rec.ownerAnsweredAt), detail: rec.ownerNumber ? mask(String(rec.ownerNumber)) : 'no' },
      { name: 'the call ended transferred', ok: call.outcome === 'transferred', detail: String(call.outcome) },
      { name: 'the run finished', ok: TERMINAL.has(String(run.status)), detail: String(run.status) },
    ];
    return { scenario: 'transfer', ok: checks.every((c) => c.ok), checks, runId };
  }
}

export function summary(pre: Check[], results: ScenarioResult[]): string {
  const line = (c: Check) => `| ${c.ok ? 'pass' : '**FAIL**'} | ${c.name} | ${c.detail ?? ''} |`;
  const out = ['## Phone calls, live end to end (E64.23)', '', '### Preflight', '', '| | Check | Detail |', '|---|---|---|', ...pre.map(line)];
  for (const r of results) {
    out.push('', `### ${r.scenario}: ${r.ok ? 'pass' : '**FAIL**'}${r.runId ? ` (run ${r.runId.slice(0, 8)})` : ''}`, '');
    if (r.error) out.push(`Error: ${r.error}`, '');
    out.push('| | Check | Detail |', '|---|---|---|', ...r.checks.map(line));
  }
  return out.join('\n');
}

async function main(): Promise<number> {
  const cfg = readEnv(process.env);
  if (!cfg.ok) {
    console.log(`skipped: not configured (missing ${cfg.missing.join(', ')}). Nothing ran; this is not a pass.`);
    return 2;
  }
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
  const file = process.argv.includes('--summary') ? process.argv[process.argv.indexOf('--summary') + 1] : process.env.GITHUB_STEP_SUMMARY;
  const t = new LiveE2E(cfg.env);
  const pre = await t.preflight();
  const results: ScenarioResult[] = [];
  if (pre.every((c) => c.ok)) {
    const plan: [string, () => Promise<ScenarioResult>][] = [
      ['menu', () => t.menuScenario('en')],
      ['menu', () => t.menuScenario('es')],
      ['stop', () => t.stopScenario()],
      ['transfer', () => t.transferScenario()],
    ];
    for (const [name, run] of plan) {
      if (only && only !== name) continue;
      try {
        results.push(await run());
      } catch (e) {
        results.push({ scenario: name, ok: false, checks: [], runId: null, error: e instanceof Error ? e.message : 'error' });
      }
    }
  }
  const text = summary(pre, results);
  console.log(text);
  if (file) appendFileSync(file, `${text}\n`);
  return pre.every((c) => c.ok) && results.length > 0 && results.every((r) => r.ok) ? 0 : 1;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`failed: ${e instanceof Error ? e.message : 'error'}`);
      process.exit(1);
    },
  );
}
