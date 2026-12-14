// A browser route's own error code reaches an MCP caller with its next step (#1502): the code is registered, so the platform's exception
// filter keeps it and the MCP error table (mcp/mcp.errors.ts) finds its sentence. Before, both arrived as a bare `CONFLICT`.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { FabricClient, FabricError } from '../src/fabric/fabric.client';

let app: NestFastifyApplication;
const stamp = `${Date.now()}`;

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
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
    payload: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }),
  });
  const result = JSON.parse(res.body).result as { isError?: boolean; content: { text?: string }[]; structuredContent?: { code?: string; session_id?: string } };
  return { isError: result.isError === true, text: result.content.map((c) => c.text ?? '').join('\n'), structured: result.structuredContent };
}

describe('a browser route error code over MCP (#1502)', () => {
  it('an ended session answers SESSION_ENDED and a takeover TAKEOVER_ACTIVE, each with its next step; a missing session names browser_open', async () => {
    const t = await token(`mcp-codes-${stamp}@example.test`);
    const fabric = app.get(FabricClient);
    let takeover = false;
    const spy = jest.spyOn(fabric, 'request').mockImplementation((async (method: string, path: string) => {
      if (method === 'POST' && path === '/v1/sessions') return { id: '00000000-0000-4000-8000-0000000000ac' };
      if (method === 'POST' && path.endsWith('/actions')) {
        if (takeover) throw new FabricError('api', 'a person holds the desktop', 409, 'takeover_active');
        return { id: 'op', state: 'succeeded', result: {} };
      }
      if (method === 'DELETE') return undefined;
      throw new Error(`unexpected ${method} ${path}`);
    }) as never);
    try {
      const open = await call(t, 'browser_open', { goal: 'Read a page' });
      const session = open.structured!.session_id!;

      takeover = true;
      const held = await call(t, 'browser_click', { session_id: session, selector: '#go' });
      expect(held.isError).toBe(true);
      expect(held.structured).toMatchObject({ code: 'TAKEOVER_ACTIVE', status: 409 });
      expect(held.text).toContain('(TAKEOVER_ACTIVE)');
      expect(held.text).toContain('A person is controlling the browser right now: wait');
      takeover = false;

      await call(t, 'browser_close', { session_id: session });
      const ended = await call(t, 'browser_click', { session_id: session, selector: '#go' });
      expect(ended.isError).toBe(true);
      expect(ended.structured).toMatchObject({ code: 'SESSION_ENDED', status: 409 });
      expect(ended.text).toContain('(SESSION_ENDED)');
      expect(ended.text).toContain('The session has ended: open a new one with browser_open.');

      const missing = await call(t, 'browser_click', { session_id: '00000000-0000-4000-8000-00000000dead', selector: '#go' });
      expect(missing.structured).toMatchObject({ code: 'SESSION_NOT_FOUND', status: 404 });
      expect(missing.text).toContain('No browser session with that id');
    } finally {
      spy.mockRestore();
    }
  });

  it('the REST route itself answers the code, not the status default', async () => {
    const t = await token(`mcp-codes-rest-${stamp}@example.test`);
    const res = await app.inject({ method: 'POST', url: '/api/browser/sessions/00000000-0000-4000-8000-00000000dead/actions', headers: { authorization: `Bearer ${t}` }, payload: { action: { type: 'tabs' } } });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ statusCode: 404, code: 'SESSION_NOT_FOUND' });
  });
});
