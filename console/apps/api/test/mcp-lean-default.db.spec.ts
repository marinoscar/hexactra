// The lean default MCP tool set (E64.20, #1523), against a real database and the whole app: a new AI app with the default consent lists
// exactly the twelve delegation tools (plus question_status, ask_human's follow-up, and the cards' app-only helpers); an app connected
// before the change lists the same tools after the migration as before it; every moved tool is reachable once its new scope is granted,
// and a step-up names that scope; a personal access token keeps every tool and the registry's descriptions; run_goal's description names
// only what is switched on for the owner.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { OAuthServerSettingsReader, PatService } from '@marinoscar/platform-api/identity';
import { createOAuthTestClient, mintOAuthTestToken, type OAuthTestClient } from '@marinoscar/platform-api/identity/testing';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';

import { createApp } from '../src/main';
import { McpSettingsReader } from '../src/mcp/mcp-settings.reader';
import { MCP_SCOPES } from '../src/mcp/mcp.scopes';
import { MCP_TOOLS } from '../src/mcp/mcp.tools';
import { PrismaService } from '../src/prisma/prisma.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
let appUrl: string;
let adminId: string;
let client: OAuthTestClient;
const stamp = randomUUID().slice(0, 8);
const HOST = `lean-${stamp}.example.test`;
const DEFAULTS = MCP_SCOPES.filter((s) => s.default).map((s) => s.id as string);
const MIGRATION = join(__dirname, '..', 'prisma', 'migrations', '20270109130000_mcp_lean_default_scopes', 'migration.sql');
const workerMode = process.env.JOBS_WORKER_MODE;

/** The default consent before E64.20. */
const OLD_DEFAULT_SCOPES = ['runs:read', 'usage:read', 'runs:write', 'tasks:write', 'inbox:read', 'inbox:write'];
/** What an app with that consent could call before E64.20 (registry order; the step-up tools not advertised). Pinned by hand. */
const OLD_DEFAULT_TOOLS = [
  'run_goal', 'run_status', 'run_wait', 'runs_list', 'run_cancel', 'run_pause', 'run_resume', 'run_export', 'run_diagnostics', 'task_consistency', 'runs_stats',
  'task_improvement_request', 'task_improvement_get', 'tasks_list', 'task_create', 'task_update', 'task_run', 'task_run_batch', 'batch_status', 'schedule_create',
  'schedule_preview', 'task_pause', 'task_resume', 'schedules_list', 'inbox_list', 'inbox_answer', 'ask_human', 'question_status', 'usage_report', 'policies_list',
  'policy_get', 'policies_export', 'hosts_list', 'run_card_poll', 'question_card_answer',
];
/** The issue's twelve, in registry order, with question_status and the cards' helpers. */
const LEAN_TOOLS = ['run_goal', 'run_status', 'run_wait', 'runs_list', 'run_cancel', 'run_pause', 'run_resume', 'tasks_list', 'task_run', 'inbox_list', 'inbox_answer', 'ask_human', 'question_status', 'run_card_poll', 'question_card_answer'];

async function login(email: string, role: 'contributor' | 'admin' = 'contributor') {
  await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  return (await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })).id;
}

async function setMcp(patch: Record<string, unknown>) {
  await app.get(SystemSettingsService).patchSettings({ mcp: patch } as never, adminId);
  app.get(McpSettingsReader).invalidate();
}

async function mint(userId: string, scopes: readonly string[]): Promise<string> {
  await prisma.oAuthGrant.updateMany({ where: { userId, clientId: client.id, revokedAt: null }, data: { revokedAt: new Date() } });
  return (await mintOAuthTestToken(prisma as never, { userId, resourceId: 'mcp', scopes, appUrl, client: { id: client.id } })).token;
}

async function rpc(token: string, body: unknown) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    payload: JSON.stringify(body),
  });
  return { status: res.statusCode, headers: res.headers, json: res.body ? JSON.parse(res.body) : null };
}

type Listed = { name: string; description: string };
const toolsOf = async (token: string): Promise<Listed[]> => {
  const r = await rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(r.status).toBe(200);
  return r.json.result.tools as Listed[];
};
const call = (token: string, name: string, args: Record<string, unknown> = {}) => rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const challengeScopes = (header: unknown) => (/scope="([^"]*)"/.exec(String(header ?? ''))?.[1] ?? '').split(' ').filter(Boolean);

/** Runs the migration's statements again (it is idempotent): what a deployment runs once on upgrade. */
async function runMigration(): Promise<void> {
  const sql = readFileSync(MIGRATION, 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith('--'))
    .join('\n');
  for (const statement of sql.split(';').map((s) => s.trim()).filter(Boolean)) await prisma.$executeRawUnsafe(statement);
}

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  appUrl = app.get(ConfigService).get<string>('appUrl')!.replace(/\/+$/, '');
  adminId = await login(`lean-admin-${stamp}@example.test`, 'admin');
  client = await createOAuthTestClient(prisma as never, { name: 'Scripted assistant', redirectUris: [`https://${HOST}/callback`], host: HOST, tokenEndpointAuthMethod: 'none' });
  await app.get(SystemSettingsService).patchSettings({ oauthServer: { enabled: true, allowedClientHosts: [HOST], allowAnyClientHost: false } } as never, adminId);
  app.get(OAuthServerSettingsReader).invalidate();
  await setMcp({ advertiseStepUpTools: false });
}, 120_000);

afterAll(async () => {
  try {
    if (app) {
      await setMcp({ advertiseStepUpTools: false });
      await app.get(SystemSettingsService).patchSettings({ oauthServer: { enabled: false, allowedClientHosts: [] } } as never, adminId);
    }
  } finally {
    await prisma?.oAuthClient.deleteMany({ where: { id: client?.id } });
    await app?.close();
  }
});

describe('the lean default (E64.20)', () => {
  it('a new app with the default consent lists exactly the twelve delegation tools, question_status and the card helpers', async () => {
    const u = await login(`lean-new-${stamp}@example.test`);
    expect(DEFAULTS).toEqual(['runs:read', 'runs:write', 'inbox:read', 'inbox:write']);
    expect((await toolsOf(await mint(u, DEFAULTS))).map((t) => t.name)).toEqual(LEAN_TOOLS);
  }, 60_000);

  it('an app connected before the change lists the same tools after the migration as before it', async () => {
    const u = await login(`lean-old-${stamp}@example.test`);
    const token = await mint(u, OLD_DEFAULT_SCOPES);
    // Before the migration, the grant holds the old scopes only: the moved tools are gone from its list.
    expect((await toolsOf(token)).map((t) => t.name)).not.toContain('policies_list');
    await runMigration();
    expect((await toolsOf(token)).map((t) => t.name)).toEqual(OLD_DEFAULT_TOOLS);
    const grant = await prisma.oAuthGrant.findFirstOrThrow({ where: { userId: u, clientId: client.id, revokedAt: null } });
    expect(grant.scopes).toEqual([...OLD_DEFAULT_SCOPES, 'runs:analyze', 'schedules:read', 'policies:read', 'fleet:read']);
    // Idempotent: a second run adds nothing.
    await runMigration();
    expect((await prisma.oAuthGrant.findUniqueOrThrow({ where: { id: grant.id } })).scopes).toEqual(grant.scopes);
    // The refresh token was widened too, so a refreshed access token keeps the tools.
    const tokens = await prisma.oAuthToken.findMany({ where: { grantId: grant.id, revokedAt: null } });
    for (const t of tokens) expect(t.scopes).toEqual(expect.arrayContaining(['runs:analyze', 'schedules:read', 'policies:read', 'fleet:read']));
    // A grant without runs:read gains nothing.
    const other = await login(`lean-other-${stamp}@example.test`);
    await mint(other, ['inbox:read']);
    await runMigration();
    expect((await prisma.oAuthGrant.findFirstOrThrow({ where: { userId: other, clientId: client.id, revokedAt: null } })).scopes).toEqual(['inbox:read']);
  }, 60_000);

  it.each([
    ['runs:analyze', 'runs_stats', {}],
    ['schedules:read', 'schedules_list', {}],
    ['policies:read', 'policies_list', {}],
    ['fleet:read', 'hosts_list', {}],
    ['usage:read', 'usage_report', {}],
    ['tasks:write', 'task_create', { name: `Lean ${stamp}`, goal: 'Check the weather' }],
  ])('%s: a step-up from the default consent names it; with it granted, %s works', async (scope, tool, args) => {
    const u = await login(`lean-${scope.replace(':', '-')}-${stamp}@example.test`);
    const refused = await call(await mint(u, DEFAULTS), tool, args);
    expect(refused.status).toBe(403);
    expect(challengeScopes(refused.headers['www-authenticate'])).toEqual([...DEFAULTS, scope]);
    const allowed = await call(await mint(u, [...DEFAULTS, scope]), tool, args);
    expect(allowed.status).toBe(200);
    const result = allowed.json.result as { isError?: boolean; content: Array<{ text?: string }> };
    // Reached the tool: no step-up and no refusal of the narrowed principal. hosts_list asks the fabric, which this test has not set up.
    expect([tool, result.content[0]?.text ?? '']).not.toEqual([tool, expect.stringMatching(/needs extra permission|not allowed|Forbidden|insufficient/i)]);
    if (tool !== 'hosts_list') expect([tool, result.isError ?? false, result.content[0]?.text]).toEqual([tool, false, expect.anything()]);
  }, 60_000);

  it("a personal access token keeps every tool and the registry's descriptions; an app's run_goal names only what is switched on", async () => {
    const u = await login(`lean-pat-${stamp}@example.test`);
    const pat = (await app.get(PatService).createToken(u, { name: `agent-${stamp}`, durationValue: 1, durationUnit: 'days' } as never)).token;
    const listed = await toolsOf(pat);
    expect(listed.map((t) => t.name)).toEqual(MCP_TOOLS.filter((t) => !t.visibility && !t.feature).map((t) => t.name));
    for (const t of listed) expect([t.name, t.description]).toEqual([t.name, MCP_TOOLS.find((x) => x.name === t.name)!.description]);
    // This owner connected no account and web search has no provider here: the description names the browser and nothing it cannot use.
    const goal = (await toolsOf(await mint(u, DEFAULTS))).find((t) => t.name === 'run_goal')!.description;
    expect(goal).toMatch(/^Give Hexactra a goal in plain words/);
    expect(goal).toMatch(/a real browser on the user's machines/);
    expect(goal).not.toMatch(/their mail|their calendar|web search|phone calls/);
  }, 60_000);
});
