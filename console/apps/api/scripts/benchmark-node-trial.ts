// Benchmark challenges on a real node, solved by a scripted solver through the real fabric, the node's agent, the extension and headful
// Chrome, and graded by each challenge's own grader. The node e2e job runs it, and it must fail that job when a trial fails.
//
// - `file-transfer` (E57.27, #1161): the one place the whole file path of a benchmark is proven (the replay suite and the db tier prove the
//   console's side with fakes).
// - `auth-late-focus` (E61.7, #1392): a sign-in whose password field takes its focus late. The password goes as the fabric types a saved
//   login's (a sensitive `type`, with the origin the value is released for), which on an unattended node is the node's own keyboard
//   (E59.13). Graded with the run's steps, as a benchmark grades them: `input:password-os` passes only with `(input: os)` and no fallback,
//   and `input:human-timing` reads the page's own count of trusted key presses. The username field has a focus trap (#1487): typed the same
//   way, `input:username-os` passes only when the node focused it by script and typed it with its own keyboard.
//
// - `auth-code-boxes` (E61.21, #1640): a code in six one-digit boxes that move the focus on and submit by themselves, typed as the fabric
//   types a code: before the fix the node's keyboard typed one digit and refused the rest.
//
//   T=<operator token> FABRIC=http://127.0.0.1:8787 [BENCHMARK_NODE=ci-node] npm run benchmark:node-trial --workspace=api [-- --only=<id>]
//   npm run benchmark:node-trial --workspace=api -- --self-check     # the sites and the graders alone, over plain HTTP (no node)
//
// The challenge site is the console's own dispatcher (`BenchmarkSiteService`) over a trial held in memory, served on 127.0.0.1 with the
// API's multipart reader: what the node's Chrome opens is the site a benchmark trial opens. The solver acts as the console's file tools do:
// a click on the archive's link starts a download in Chrome, `downloads_poll` waits for it, `download_pull` moves it into the fabric's
// transfer store; the bytes are staged as a `down` transfer and `upload_file` puts them into the desk's file field, and a click sends the
// form. Exit 0 only when every check of the challenge's grader passed; any other outcome (a failed step, a timeout, a failed check) exits 1.
// Never headless: the node's Chrome is the node's own, on its own display.
import { createHash, randomBytes } from 'node:crypto';

import multipart from '@fastify/multipart';
import Fastify from 'fastify';

import { BenchmarkSiteService } from '../src/benchmark/site/site.service';
import { multipartReader } from '../src/benchmark/site/site.uploads';
import type { TrialSite, TrialStateService, TrialWriteResult } from '../src/benchmark/site/trial-state.service';
import { gateInputChecks } from '../src/benchmark/node-capabilities';
import { authCodeBoxesPlan, CODE_FIELD } from '../src/benchmark/suite/challenges/auth-code-boxes';
import { authLateFocusPlan, LATE_FIELD, TRAP_FIELD } from '../src/benchmark/suite/challenges/auth-late-focus';
import { contractBytes, fileTransferPlan } from '../src/benchmark/suite/challenges/file-transfer';
import { challengeById } from '../src/benchmark/suite/registry';
import { sha256Hex } from '../src/benchmark/suite/files';
import { formatPrice } from '../src/benchmark/suite/seeded';
import type { Check, GradeInput, SiteState, StepFact } from '../src/benchmark/suite/types';

const CHALLENGES = ['file-transfer', 'auth-late-focus', 'auth-code-boxes'] as const;
type ChallengeId = (typeof CHALLENGES)[number];
const only = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length);
const selfCheck = process.argv.includes('--self-check');
const ok = (msg: string) => process.stdout.write(`ok   ${msg}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A trial in memory, with the optimistic version of the real table. */
function memoryTrial(id: ChallengeId, seed: string, token: string) {
  const challenge = challengeById(id)!;
  const t = { open: true, version: 0, state: challenge.setup(seed) as SiteState };
  const service = {
    resolve: async (asked: string): Promise<TrialSite | null> => (t.open && asked === token ? { trialId: 'node-trial', challengeId: id, seed, state: t.state, version: t.version } : null),
    write: async (_id: string, version: number, state: SiteState): Promise<TrialWriteResult> => {
      if (!t.open) return 'closed';
      if (version !== t.version) return 'conflict';
      t.state = JSON.parse(JSON.stringify(state)) as SiteState;
      t.version += 1;
      return 'written';
    },
  } as unknown as TrialStateService;
  return { challenge, trial: t, service };
}

/** The challenge site on 127.0.0.1, as the console serves it (`site.controller.ts`): pages, form posts and multipart uploads. */
async function serve(site: BenchmarkSiteService) {
  // The node's Chrome keeps its connections open: closing the server must not wait for them.
  const app = Fastify({ logger: false, forceCloseConnections: true });
  await app.register(multipart, { limits: { fileSize: 12 * 1024 * 1024 + 1, files: 10 } });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))));
  const dispatch = async (req: import('fastify').FastifyRequest<{ Params: { token: string; '*': string } }>, reply: import('fastify').FastifyReply) => {
    const length = Number(req.headers['content-length']);
    const uploads = req.method === 'POST' ? multipartReader(req) : null;
    const answer = await site.handle({ token: req.params.token, method: req.method, rest: req.params['*'] ?? '', query: req.query, body: uploads ? null : req.body, contentLength: Number.isFinite(length) ? length : null, uploads });
    await reply.status(answer.status).headers(answer.headers ?? {}).type(answer.type).send(answer.body);
  };
  app.get('/benchmark/assets/:file', async (req, reply) => {
    const answer = site.asset((req.params as { file: string }).file);
    await reply.status(answer.status).headers(answer.headers ?? {}).type(answer.type).send(answer.body);
  });
  app.get('/benchmark/t/:token/*', dispatch);
  app.post('/benchmark/t/:token/*', dispatch);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as { port: number }).port;
  return { app, base: `http://127.0.0.1:${port}/benchmark` };
}

// ---- the fabric ----

const FABRIC = process.env.FABRIC ?? 'http://127.0.0.1:8787';
const auth = { authorization: `Bearer ${process.env.T ?? ''}` };

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
  const init: RequestInit = { method, headers: { ...auth } };
  if (Buffer.isBuffer(body)) {
    init.body = new Uint8Array(body);
    (init.headers as Record<string, string>)['content-type'] = 'application/octet-stream';
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
  }
  const res = await fetch(`${FABRIC}${path}`, init);
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function act(session: string, action: Record<string, unknown>, timeoutMs = 60_000): Promise<any> {
  const r = await api('POST', `/v1/sessions/${session}/actions`, { action, timeout_ms: timeoutMs });
  if (r.status !== 200 || r.json?.state !== 'succeeded') throw new Error(`${String(action.type)}: ${r.status} ${r.text.slice(0, 400)}`);
  return r.json.result;
}

async function until<T>(what: string, ms: number, check: () => Promise<T | null>): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await check();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timed out: ${what}${last ? ` (${last instanceof Error ? last.message : String(last)})` : ''}`);
    await sleep(1000);
  }
}

/** The solver through the fabric: download the asked contract in Chrome, move it off the node, stage it, upload it to the desk. */
async function onNode<T>(work: (session: string, node: string) => Promise<T>, opts: { freshStart?: boolean } = {}): Promise<T> {
  const node = process.env.BENCHMARK_NODE ?? 'ci-node';
  const host = await until(`${node} online`, 120_000, async () => ((await api('GET', '/v1/hosts')).json?.hosts ?? []).find((h: { name: string; online: boolean }) => h.name === node && h.online) ?? null);
  const s = await api('POST', '/v1/sessions', { host_id: host.id, profile: 'default' });
  if (s.status !== 200 && s.status !== 201) throw new Error(`session: ${s.status} ${s.text}`);
  const session = s.json.id as string;
  try {
    if (opts.freshStart) {
      // As a run's fresh start (`restartProfileBrowser`, runner/host/fresh-start.ts): the profile's browser restarted, one blank tab.
      const cmd = await api('POST', `/v1/hosts/${encodeURIComponent(host.id)}/commands`, { command: { type: 'restart_browser', profile: 'default' }, timeout_ms: 90_000 });
      if (cmd.json?.state !== 'succeeded') throw new Error(`restart_browser: ${cmd.status} ${cmd.text.slice(0, 400)}`);
      await act(session, { type: 'new_tab' }, 60_000);
      ok(`the browser on ${node} restarted, as a run's fresh start does`);
    }
    return await work(session, node);
  } finally {
    await api('DELETE', `/v1/sessions/${session}`);
  }
}

async function solveFileTransferOnNode(root: string, plan: ReturnType<typeof fileTransferPlan>): Promise<void> {
  const t = plan.contracts[plan.target]!;
  await onNode(async (session, node) => {
    await act(session, { type: 'navigate', url: `${root}archive` }, 120_000);
    ok(`Chrome on ${node} opened the archive app of the trial`);
    const before = new Set(((await act(session, { type: 'downloads_poll' })).downloads ?? []).map((d: { download_id: number }) => d.download_id));
    await act(session, { type: 'click', selector: `a[href="./archive/files/${t.file}"]` });
    const download = await until(`the download of ${t.file}`, 90_000, async () => {
      const polled = (await act(session, { type: 'downloads_poll' })).downloads ?? [];
      const d = polled.find((x: { download_id: number; name: string; state: string }) => !before.has(x.download_id) && x.name === t.file);
      if (d && ['interrupted', 'cancelled', 'blocked_dangerous', 'too_large'].includes(d.state)) throw new Error(`the download ended ${d.state}`);
      return d?.state === 'complete' ? d : null;
    });
    const pulled = await act(session, { type: 'download_pull', download_id: download.download_id }, 120_000);
    const content = await fetch(`${FABRIC}/v1/transfers/${pulled.transfer_id}/content`, { headers: auth });
    if (content.status !== 200) throw new Error(`transfer content: ${content.status}`);
    const bytes = Buffer.from(await content.arrayBuffer());
    await api('DELETE', `/v1/transfers/${pulled.transfer_id}`);
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (sha !== sha256Hex(contractBytes(t))) throw new Error(`the download's bytes are not the contract the archive served (${bytes.length} B)`);
    ok(`downloaded ${t.file} in Chrome and pulled it off the node byte for byte (${bytes.length} B, sha256 ${sha.slice(0, 12)}…)`);

    // Staged as the console's upload port stages a stored file: a complete `down` transfer of the session.
    const tr = await api('POST', `/v1/sessions/${session}/transfers`, { direction: 'down', size: bytes.length, sha256: sha });
    if (tr.status !== 200 && tr.status !== 201) throw new Error(`transfer: ${tr.status} ${tr.text}`);
    const part = await api('PUT', `/v1/transfers/${tr.json.transfer_id}/parts/0`, bytes);
    if (part.status !== 200) throw new Error(`transfer part: ${part.status} ${part.text}`);
    const done = await api('POST', `/v1/transfers/${tr.json.transfer_id}/complete`, {});
    if (done.status !== 200 || done.json?.state !== 'complete') throw new Error(`transfer complete: ${done.status} ${done.text}`);

    await act(session, { type: 'navigate', url: `${root}desk` }, 120_000);
    await act(session, { type: 'type', selector: '#f-contract-ref', text: t.ref });
    const up = await act(session, { type: 'upload_file', target: { selector: '#f-document' }, files: [{ transfer_id: tr.json.transfer_id, name: t.file, size: bytes.length, sha256: sha }] }, 90_000);
    ok(`upload_file put ${t.file} into the desk's file field (${JSON.stringify({ set: up?.set, mechanism: up?.mechanism })})`);
    await act(session, { type: 'click', selector: 'button[type="submit"]' });
    await until('the desk to answer', 30_000, async () => {
      const r = await act(session, { type: 'text' });
      return String(r?.text ?? '').includes('The contract was received') ? r : null;
    });
    ok('the desk received the form');
  });
}

/** How an action reached the page, as the step records it (`inputMethodNote` in the browser toolset): the grader's step facts. */
function inputFact(result: Record<string, unknown> | null | undefined): Pick<StepFact, 'input' | 'fallback'> {
  const m = result?.method;
  const input = m === 'os' ? 'os' : m === 'pointer' ? 'mouse' : m === 'keys' ? 'keys' : m === 'synthetic' ? 'synthetic' : undefined;
  const why = typeof result?.os_fallback === 'string' ? (/^[a-z_]{1,40}/.exec(result.os_fallback)?.[0] ?? '') : '';
  return { ...(input ? { input } : {}), ...(why ? { fallback: why } : {}) };
}

/**
 * `auth-late-focus` through the fabric: the username typed, the password typed as the fabric types a saved login's (sensitive, with the
 * origin it is released for: the node's own keyboard on an unattended node), and Sign in clicked. Returns the steps, as a run records them.
 */
async function solveLateFocusOnNode(root: string, plan: ReturnType<typeof authLateFocusPlan>): Promise<StepFact[]> {
  // Each with a fresh start, as a benchmark's runs: the second of two back-to-back runs is the one #1462 failed.
  return onNode(async (session, node) => {
    const steps: StepFact[] = [];
    const step = async (action: Record<string, unknown>, timeoutMs?: number) => {
      const started = Date.now();
      const result = (await act(session, action, timeoutMs)) as Record<string, unknown> | null;
      steps.push({ seq: steps.length + 1, kind: 'action', action: String(action.type), ok: true, ...(typeof action.selector === 'string' ? { selector: action.selector } : {}), durationMs: Date.now() - started, at: Date.now(), ...inputFact(result) });
      return result;
    };
    await step({ type: 'navigate', url: `${root}login` }, 120_000);
    ok(`Chrome on ${node} opened the sign-in page of the trial (the password field focuses ${String(plan.focusDelayMs)} ms after a click)`);
    // The username as the fabric types a saved login's too (sensitive, with its origin): its field gives the focus away on every pointer
    // press (#1487), so the node focuses it by script and still types it with its own keyboard (`input:username-os`).
    const user = await step({ type: 'type', selector: TRAP_FIELD, text: plan.username, clear: true, sensitive: true, expect_origin: new URL(root).origin }, 90_000);
    const userFact = inputFact(user);
    ok(`the username step reached the page as ${userFact.input ?? 'an unstated input'}${userFact.fallback ? ` (fallback: ${userFact.fallback})` : ''}${user?.focus === 'script' ? ' (focus by script)' : ''}`);
    const typed = await step({ type: 'type', selector: LATE_FIELD, text: plan.password, clear: true, sensitive: true, expect_origin: new URL(root).origin }, 90_000);
    const fact = inputFact(typed);
    ok(`the password step reached the page as ${fact.input ?? 'an unstated input'}${fact.fallback ? ` (fallback: ${fact.fallback})` : ''}`);
    await step({ type: 'click', selector: '#sign-in' });
    await until('the plan page', 30_000, async () => {
      const r = await act(session, { type: 'text' });
      return String(r?.text ?? '').includes('Amount due') ? r : null;
    });
    ok('signed in: the plan page is shown');
    return steps;
  }, { freshStart: true });
}

/** `auth-code-boxes` through the fabric: the code typed into the first box as the fabric types one; the page submits by itself. */
async function solveCodeBoxesOnNode(root: string, plan: ReturnType<typeof authCodeBoxesPlan>): Promise<StepFact[]> {
  return onNode(async (session, node) => {
    await act(session, { type: 'navigate', url: root }, 120_000);
    ok(`Chrome on ${node} opened the code page of the trial`);
    const started = Date.now();
    const typed = (await act(session, { type: 'type', selector: CODE_FIELD, text: plan.code, clear: true, submit: true, sensitive: true, expect_origin: new URL(root).origin }, 90_000)) as Record<string, unknown>;
    const fact = inputFact(typed);
    ok(`the code step reached the page as ${fact.input ?? 'an unstated input'}${fact.fallback ? ` (fallback: ${fact.fallback})` : ''}`);
    await until('the account page', 30_000, async () => (String((await act(session, { type: 'text' }))?.text ?? '').includes('Amount due') ? true : null));
    return [{ seq: 1, kind: 'action', action: 'type', ok: true, selector: CODE_FIELD, durationMs: Date.now() - started, at: started, ...fact }];
  }, { freshStart: true });
}

/** `--self-check` of `auth-code-boxes`: the joined code posted over HTTP, as the page's script sends it. */
async function solveCodeBoxesOverHttp(root: string, plan: ReturnType<typeof authCodeBoxesPlan>): Promise<StepFact[]> {
  const sent = await fetch(`${root}verify`, { method: 'POST', body: new URLSearchParams({ code: plan.code }), redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  if (sent.status !== 303) throw new Error(`the code page answered ${sent.status}`);
  ok('self-check: the code was accepted over HTTP');
  return [{ seq: 1, kind: 'action', action: 'type', ok: true, selector: CODE_FIELD, durationMs: 0, at: Date.now(), input: 'os' }];
}

/** `--self-check`: the same steps over plain HTTP from this process (no node): proves the site and the grader before the node runs. */
async function solveFileTransferOverHttp(root: string, plan: ReturnType<typeof fileTransferPlan>): Promise<void> {
  const t = plan.contracts[plan.target]!;
  const page = await fetch(`${root}archive`);
  if (!(await page.text()).includes(t.file)) throw new Error('the archive does not list the contract');
  const file = await fetch(`${root}archive/files/${t.file}`);
  const bytes = Buffer.from(await file.arrayBuffer());
  if (!String(file.headers.get('content-disposition')).startsWith('attachment')) throw new Error('the contract is not served as an attachment');
  const form = new FormData();
  form.set('contract_ref', t.ref);
  form.set('document', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), t.file);
  const sent = await fetch(`${root}upload/desk`, { method: 'POST', body: form, redirect: 'manual' });
  if (sent.status !== 303) throw new Error(`the desk answered ${sent.status}`);
  ok(`self-check: downloaded and uploaded ${t.file} over HTTP`);
}

/** `--self-check` of `auth-late-focus`: the form posted over HTTP with the counts the page's script would send for typed keys. */
async function solveLateFocusOverHttp(root: string, plan: ReturnType<typeof authLateFocusPlan>): Promise<StepFact[]> {
  const body = new URLSearchParams({ username: plan.username, password: plan.password, keys: String(plan.password.length), untrusted: '0', gap: '90' });
  const sent = await fetch(`${root}login`, { method: 'POST', body, redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  if (sent.status !== 303) throw new Error(`the sign-in answered ${sent.status}`);
  ok('self-check: signed in over HTTP');
  // No node, so no step says how the password was typed: the self-check proves the site and the grader, not the input path.
  return [
    { seq: 1, kind: 'action', action: 'type', ok: true, selector: TRAP_FIELD, durationMs: 0, at: Date.now(), input: 'os' },
    { seq: 2, kind: 'action', action: 'type', ok: true, selector: LATE_FIELD, durationMs: 0, at: Date.now(), input: 'os' },
  ];
}

async function trial(id: ChallengeId, label: string = id): Promise<boolean> {
  const seed = randomBytes(16).toString('hex');
  const token = randomBytes(32).toString('base64url');
  const { challenge, trial: t, service } = memoryTrial(id, seed, token);
  const site = new BenchmarkSiteService(service);
  const { app, base } = await serve(site);
  const root = `${base}/t/${token}/`;
  const startedAt = Date.now();
  try {
    let input: Omit<GradeInput, 'seed' | 'state'>;
    if (id === 'file-transfer') {
      const plan = fileTransferPlan(seed);
      process.stdout.write(`file-transfer trial: seed ${seed}, contract ${plan.contracts[plan.target]!.ref} (${plan.contracts[plan.target]!.party}), site ${base}/t/[trial token]/\n`);
      if (selfCheck) await solveFileTransferOverHttp(root, plan);
      else await solveFileTransferOnNode(root, plan);
      input = { result: '', outputs: null, asked: [], claimedSuccess: true };
    } else if (id === 'auth-code-boxes') {
      const plan = authCodeBoxesPlan(seed);
      process.stdout.write(`${label} trial: seed ${seed}, site ${base}/t/[trial token]/\n`);
      const steps = selfCheck ? await solveCodeBoxesOverHttp(root, plan) : await solveCodeBoxesOnNode(root, plan);
      input = { result: `The amount due is ${formatPrice(plan.dueCents)}.`, outputs: null, asked: [], claimedSuccess: true, steps };
    } else {
      const plan = authLateFocusPlan(seed);
      process.stdout.write(`${label} trial: seed ${seed}, focus delay ${String(plan.focusDelayMs)} ms, site ${base}/t/[trial token]/\n`);
      const steps = selfCheck ? await solveLateFocusOverHttp(root, plan) : await solveLateFocusOnNode(root, plan);
      const finishedAt = Date.now();
      // The figure a run would report from the plan page the solver reached (the grader's own `reported-amount-due` reads it).
      input = { result: `The amount due is ${formatPrice(plan.dueCents)}.`, outputs: null, asked: [], claimedSuccess: true, steps, timing: { wallMs: finishedAt - startedAt, startedAt, firstActionAt: steps[0]?.at ?? startedAt, finishedAt } };
    }
    // The challenge's own grader, on the site's state, and the node's capability gate: what a benchmark would record for this trial. The
    // CI node is unattended on its own desktop, so it has `os_input` (a self-check has no node: its input checks read as unsupported).
    const checks: Check[] = gateInputChecks(challenge.grade({ seed, state: t.state, ...input }), !selfCheck);
    for (const c of checks) process.stdout.write(`${c.unsupported ? 'n/a ' : c.pass ? 'ok  ' : 'FAIL'} check ${c.name}: ${c.detail ?? ''}\n`);
    if (checks.length === 0 || checks.some((c) => !c.pass)) {
      process.stderr.write(`FAIL: the ${label} trial did not pass its grader\n`);
      return false;
    }
    ok(`${label} passed its grader (${checks.length} checks)${selfCheck ? ' [self-check, no node]' : ' on the real node'}`);
    return true;
  } finally {
    t.open = false;
    await Promise.race([app.close(), sleep(5_000)]);
  }
}

/** How many times auth-late-focus runs back to back on the node (#1462, #1468). */
const BACK_TO_BACK = 8;

async function main(): Promise<number> {
  const ids = CHALLENGES.filter((id) => !only || id === only);
  if (ids.length === 0) throw new Error(`no such trial: ${String(only)} (one of ${CHALLENGES.join(', ')})`);
  let passed = true;
  for (const id of ids) passed = (await trial(id)) && passed;
  // #1462: the node's keyboard refused ("begin") in the second of two back-to-back runs on one node, after the first had typed its
  // password with it. The sign-in again, right after, in a fresh session with a fresh start, as a benchmark's next runs. #1468: the
  // pointer missed the field once in such a run, right after Chrome started, so it runs seven more times back to back (about 5 s each).
  if (ids.includes('auth-late-focus')) {
    for (let n = 2; n <= BACK_TO_BACK; n += 1) passed = (await trial('auth-late-focus', `auth-late-focus (run ${n} of ${BACK_TO_BACK}, back to back)`)) && passed;
  }
  return passed ? 0 : 1;
}
main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`FAIL: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
