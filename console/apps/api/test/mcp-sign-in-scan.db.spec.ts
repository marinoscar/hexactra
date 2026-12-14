// browser_request_human over MCP with the one sign-in card (credentials) and the scan card (#1491): what the fabric is sent, what the
// caller reads back (the username, never the password; a link, never the picture) and what is refused.
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { FabricClient } from '../src/fabric/fabric.client';

let app: NestFastifyApplication;
const stamp = `${Date.now()}`;
const PASSWORD = 'pw-never-returned-7Q';

const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
});
afterAll(async () => {
  await app?.close();
});

async function token(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  return new URL(String(res.headers.location)).searchParams.get('token')!;
}

let nextId = 1;
async function call(t: string, name: string, args: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
    payload: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }),
  });
  const result = JSON.parse(res.body).result as { isError?: boolean; content: { type: string; text?: string }[] };
  const raw = JSON.stringify(result);
  const textOf = result.content.map((c) => c.text ?? '').join('\n');
  let body: unknown = textOf;
  try {
    body = JSON.parse(textOf.slice(textOf.indexOf('{')));
  } catch {
    // An error or a sentence: keep the text.
  }
  return { isError: result.isError === true, text: textOf, body, raw, kinds: result.content.map((c) => c.type) };
}

interface Handoff {
  id: string;
  status: string;
  input: string;
  kind: string;
  response?: { outcome: string; value?: string };
}

/** A fabric that keeps its handoffs; `bluetooth` is what the session's machine reports. */
function fakeFabric(opts: { bluetooth?: boolean | null } = {}) {
  const fabric = app.get(FabricClient);
  const bodies: Record<string, unknown>[] = [];
  const handoffs = new Map<string, Handoff>();
  const request = jest.spyOn(fabric, 'request').mockImplementation((async (method: string, path: string, o: { body?: Record<string, unknown> } = {}) => {
    if (method === 'POST' && path === '/v1/sessions') return { id: '00000000-0000-4000-8000-0000000000ab' };
    if (method === 'GET' && path.startsWith('/v1/sessions/')) return { id: 'x', host_id: 'host-1' };
    if (method === 'POST' && path.endsWith('/handoffs')) {
      bodies.push(o.body!);
      const id = randomUUID();
      handoffs.set(id, { id, status: 'pending', input: String(o.body!.input), kind: String(o.body!.kind) });
      return { handoff: { id, viewer_url: null, page: { title: 'Sign in', url: 'https://accounts.example.test/login' }, expires_at: new Date(Date.now() + 180_000).toISOString() } };
    }
    if (method === 'GET' && path.startsWith('/v1/handoffs/')) return handoffs.get(path.split('/').pop()!);
    if (method === 'POST' && path.endsWith('/actions')) return { id: 'op', state: 'succeeded', result: { tabs: [{ active: true, url: 'https://accounts.example.test/login', title: 'Sign in' }], url: 'https://accounts.example.test/login' } };
    if (method === 'DELETE' || path.endsWith('/cancel')) return undefined;
    throw new Error(`unexpected ${method} ${path}`);
  }) as never);
  const hosts = jest.spyOn(fabric, 'hosts').mockResolvedValue([{ id: 'host-1', bluetooth: opts.bluetooth ?? null }] as never);
  return { bodies, handoffs, restore: () => (request.mockRestore(), hosts.mockRestore()) };
}

describe('browser_request_human: the sign-in card and the scan card (#1491)', () => {
  it('lists credentials, scan and scan_source in the tool, and keeps every earlier input', async () => {
    const t = await token(`mcp-signin-list-${stamp}@example.test`);
    const res = await app.inject({ method: 'POST', url: '/api/mcp', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const tool = (JSON.parse(res.body).result.tools as { name: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }[]).find((x) => x.name === 'browser_request_human')!;
    expect(tool.inputSchema.properties.input.enum).toEqual(['none', 'text', 'secret', 'choice', 'multi_choice', 'number', 'confirm', 'takeover', 'credentials', 'scan']);
    expect(tool.inputSchema.properties.scan_source.enum).toEqual(['page', 'desktop']);
  });

  it('asks for a sign-in once: the username comes back, the password never does', async () => {
    const t = await token(`mcp-signin-${stamp}@example.test`);
    const f = fakeFabric();
    try {
      const session = ((await call(t, 'browser_open', { goal: 'Sign in' })).body as { session_id: string }).session_id;
      const asked = await call(t, 'browser_request_human', { session_id: session, kind: 'login', prompt: 'Sign in to Example', input: 'credentials' });
      expect(asked.isError).toBe(false);
      expect(f.bodies[0]).toMatchObject({ kind: 'login', input: 'credentials', prompt: 'Sign in to Example' });
      const { handoffId, how_to_answer } = asked.body as { handoffId: string; how_to_answer: string };
      // The one card is in the owner's inbox, and the caller gets its link to pass on.
      const qs = await app.inject({ method: 'GET', url: '/api/questions?status=pending', headers: { authorization: `Bearer ${t}` } });
      const q = (qs.json().data as { id: string; input: string; browserBound: boolean }[]).find((x) => x.input === 'credentials')!;
      expect(q).toMatchObject({ input: 'credentials', browserBound: true });
      expect(how_to_answer).toContain(`/inbox/q/${q.id}`);

      const pending = await call(t, 'browser_handoff_status', { session_id: session, handoff_id: handoffId });
      expect(pending.body).toMatchObject({ status: 'pending', secretAvailable: false });

      // The owner answered on the console: the fabric holds the password and reports the username only.
      Object.assign(f.handoffs.get(handoffId)!, { status: 'completed', response: { outcome: 'completed', value: 'ana@example.test' } });
      const done = await call(t, 'browser_handoff_status', { session_id: session, handoff_id: handoffId });
      expect(done.body).toMatchObject({ status: 'completed', outcome: 'completed', value: 'ana@example.test', secretAvailable: true });
      for (const r of [asked, pending, done]) expect(r.raw).not.toContain(PASSWORD);
    } finally {
      f.restore();
    }
  });

  it('asks for a scan: a three-minute handoff the person marks done, a link and never a picture, not answerable over MCP', async () => {
    const t = await token(`mcp-scan-${stamp}@example.test`);
    const f = fakeFabric();
    try {
      const session = ((await call(t, 'browser_open', { goal: 'Sign in with the app' })).body as { session_id: string }).session_id;
      const asked = await call(t, 'browser_request_human', { session_id: session, kind: 'login', prompt: 'Scan the code with the app', input: 'scan' });
      expect(asked.isError).toBe(false);
      // To the fabric a scan is a handoff the person marks done, with the scan's own short wait.
      expect(f.bodies[0]).toMatchObject({ kind: 'login', input: 'none', timeout_ms: 180_000 });
      expect(asked.kinds).toEqual(['text']);
      const { how_to_answer } = asked.body as { how_to_answer: string };
      const qs = await app.inject({ method: 'GET', url: '/api/questions?status=pending', headers: { authorization: `Bearer ${t}` } });
      const q = (qs.json().data as { id: string; input: string }[]).find((x) => x.input === 'scan')!;
      expect(how_to_answer).toContain(`/inbox/q/${q.id}`);
      // Done is pressed only on the web app, the Android app and the inbox: never through an MCP client.
      const relayed = await call(t, 'inbox_answer', { question_id: q.id, outcome: 'completed' });
      expect(relayed.isError).toBe(true);
      expect(relayed.text).toMatch(/CHANNEL_NOT_ALLOWED|not allowed|cannot be answered/i);

      // A longer wait than a scan allows, a kind a scan is not for, and scan_source on another input never reach the fabric.
      expect((await call(t, 'browser_request_human', { session_id: session, kind: 'login', prompt: 'Scan', input: 'scan', timeout_s: 3600 })).text).toMatch(/at most 10 minutes/);
      expect((await call(t, 'browser_request_human', { session_id: session, kind: 'other', prompt: 'Scan', input: 'scan' })).text).toMatch(/scan is for kind/);
      expect((await call(t, 'browser_request_human', { session_id: session, kind: 'other', prompt: 'Name?', input: 'text', scan_source: 'page' })).text).toMatch(/only allowed with scan/);
      expect(f.bodies).toHaveLength(1);
    } finally {
      f.restore();
    }
  });

  it("refuses a desktop scan on a machine that said it has no Bluetooth, and asks nothing", async () => {
    const t = await token(`mcp-scan-bt-${stamp}@example.test`);
    const f = fakeFabric({ bluetooth: false });
    try {
      const session = ((await call(t, 'browser_open', { goal: 'Passkey' })).body as { session_id: string }).session_id;
      const refused = await call(t, 'browser_request_human', { session_id: session, kind: 'passkey', prompt: 'Scan the passkey code', input: 'scan', scan_source: 'desktop' });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/SCAN_NO_BLUETOOTH/);
      expect(refused.text).toMatch(/takeover/);
      expect(f.bodies).toHaveLength(0);
      // A scan of the page needs no Bluetooth there.
      expect((await call(t, 'browser_request_human', { session_id: session, kind: 'login', prompt: 'Scan the code', input: 'scan' })).isError).toBe(false);
    } finally {
      f.restore();
    }
  });
});
