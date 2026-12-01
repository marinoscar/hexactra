// E58.24: the owner's own world for a sign-in card, as production wires it: the application's own secrets policy (the built-in store by
// default, no choice made), RunSecretsService, SaveLoginService, provider registration, question broker and built-in store, and a goal runner
// over them. Only the fabric is the in-memory fake (the app's FabricClient answers from it; it holds the typed password as the real one does,
// and hands it to the store's save route on a save), and the model is scripted. Used by save-sign-in-default.db.spec.ts and by the real-browser test of the Inbox question page.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AiService } from '@marinoscar/platform-api/ai';
import { JobWorker } from '@marinoscar/platform-api/jobs';

import { FabricClient } from '../../src/fabric/fabric.client';
import { PrismaService } from '../../src/prisma/prisma.service';
import { QuestionsService } from '../../src/questions/questions.service';
import { GoalRunnerService } from '../../src/runner/goal-runner.service';
import { BuiltinSecretsProvider } from '../../src/secrets/builtin/store.provider';
import { RunSecretsService } from '../../src/secrets/run-secrets.service';
import { SecretsPolicyService } from '../../src/secrets/secrets-policy.service';
import { TasksService } from '../../src/tasks/tasks.service';
import { fakeSecretsFabric } from './fake-secrets-fabric';

/** The owner's sign-in page in run e3b31969 (an https page of a site with no saved login). */
export const MARRIOTT_PAGE = 'https://www.marriott.com/loyalty/earn.mi';
export const MARRIOTT_ORIGIN = 'https://www.marriott.com';

export type Call = [name: string, args: Record<string, unknown>];

/** A model that makes the scripted tool calls, one script per round. */
export function scriptedAi(scripts: Call[][]) {
  const outputs: string[] = [];
  const runTools = jest.fn(async (req: { tools: { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> }[]; onStep?: (s: unknown) => void }) => {
    const script = scripts.shift() ?? [];
    let step = 0;
    for (const [name, args] of script) {
      const t = req.tools.find((x) => x.tool.name === name);
      outputs.push(t ? String(await t.execute(args, { userId: 'u' })) : `NO TOOL ${name}`);
      req.onStep?.({ step: ++step, response: { usage: { inputTokens: 10, outputTokens: 5 } }, calls: [] });
    }
    return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
  });
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, outputs };
}

export const askSignIn: Call = ['request_human', { kind: 'login', prompt: 'Sign in to Marriott Bonvoy (marriott.com).', input: 'credentials', choices: null, options: null, remember_label: null }];
export const typeUser = (username: string): Call => ['type_text', { selector: '#user', text: username, submit: false }];
export const typePassword: Call = ['type_handoff_secret', { selector: '#pw', submit: true, parameter: null }];
export const finish: Call = ['finish', { success: true, result: 'Signed in.' }];

export async function login(app: NestFastifyApplication, email: string, role = 'contributor'): Promise<{ userId: string; token: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id, token };
}

/**
 * The deployment's saved-logins switch, on as on the owner's console (their lookups ran). The db tier shares one database across spec files:
 * a spec that turns it on turns it back off (the default) in its `afterAll`.
 */
export async function deploymentSwitch(app: NestFastifyApplication, stamp: string, enabled: boolean): Promise<void> {
  const admin = await login(app, `admin-signin-${stamp}@example.test`, 'admin');
  const r = await app.inject({ method: 'PATCH', url: '/api/system-settings', headers: { authorization: `Bearer ${admin.token}` }, payload: { secrets: { agentUse: { enabled } } } });
  if (r.statusCode !== 200) throw new Error(`system settings: ${r.statusCode} ${r.body}`);
  app.get(SecretsPolicyService).invalidate();
}

/**
 * The app's job worker is stopped: an answer queues the run's resume (`browser.goal.run`), and the spec advances the run itself, with its
 * scripted model, instead of the app's worker with no model at all.
 */
export async function stopJobWorker(app: NestFastifyApplication): Promise<void> {
  await app.get(JobWorker, { strict: false }).stop();
}

export function signInWorld(app: NestFastifyApplication) {
  const prisma = app.get(PrismaService);
  const fabric = fakeSecretsFabric(MARRIOTT_PAGE);
  // The application's own FabricClient answers from the in-memory fabric: every service of the app (the question broker behind
  // POST /api/questions/:id/answer, the save-login service, the provider registration) reaches it as it would reach the real one.
  const appFabric = app.get(FabricClient);
  Object.assign(appFabric, { request: fabric.client.request, config: (fabric.client as unknown as { config: unknown }).config });
  const store = app.get(BuiltinSecretsProvider);
  // The fabric calls the store's save route back with the password it holds (the route's own auth is tested in secrets-store.db.spec.ts).
  fabric.state.builtinSave = async (c) => {
    const password = Buffer.from(c.password, 'utf8');
    try {
      return await store.saveLogin({ ownerId: c.owner, name: c.name, username: c.username, origin: c.origin, password, ...(c.clientLabel ? { clientLabel: c.clientLabel } : {}) });
    } finally {
      password.fill(0);
    }
  };
  const questions = app.get(QuestionsService);
  const secrets = app.get(RunSecretsService);
  const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn() };
  const runnerWith = (ai: AiService) => {
    const r = new GoalRunnerService(prisma, app.get(TasksService), appFabric, ai, notifier as never, questions);
    r.secrets = secrets;
    return r;
  };
  /** The owner's logins in the built-in store for `origin` (names and usernames; never a value). */
  const storedLogins = (ownerId: string, origin = MARRIOTT_ORIGIN) => store.lookup(ownerId, origin, 'login');
  return { prisma, fabric, questions, secrets, runnerWith, storedLogins };
}
export type SignInWorld = ReturnType<typeof signInWorld>;

/** A task run that looks up a saved login, finds none, and asks the owner on a `credentials` card. Returns the run and its card. */
export async function askedToSignIn(w: SignInWorld, ownerId: string, label: string) {
  const db = w.prisma.forUser({ userId: ownerId });
  const task = await db.task.create({ data: { userId: ownerId, name: `Marriott ${label}`, goal: 'Keep my Marriott session active.', useSavedLogins: true, confirmRiskyActions: false } });
  const run = await db.run.create({ data: { userId: ownerId, taskId: task.id, goal: 'Keep my Marriott session active.' } });
  const first = scriptedAi([[['saved_logins', {}], askSignIn]]);
  const status = await w.runnerWith(first.ai).advance(run.id, ownerId, null);
  if (status !== 'waiting_human') throw new Error(`expected waiting_human, got ${status}: ${first.outputs.join(' | ')}`);
  const q = await w.prisma.question.findFirstOrThrow({ where: { runId: run.id, input: 'credentials' } });
  return { run, q };
}

/** The agent types the owner's sign-in and finishes. */
export async function typedAndFinished(w: SignInWorld, runId: string, ownerId: string, username: string): Promise<string> {
  const second = scriptedAi([[typeUser(username), typePassword, finish]]);
  return w.runnerWith(second.ai).advance(runId, ownerId, null);
}

export async function saveSteps(w: SignInWorld, runId: string): Promise<[string | null, boolean, string | null][]> {
  const steps = await w.prisma.runStep.findMany({ where: { runId, action: 'save_sign_in' }, orderBy: { seq: 'asc' } });
  return steps.map((s) => [s.action, s.ok, s.summary]);
}
