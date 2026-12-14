// What Hexactra can do, said in run_goal's and task_run's descriptions for an app signed in with OAuth (E64.20, #1523), without a database:
// the sentence, the reads behind it (each fails closed, each follows the app's own limits), and tools/list per caller (a personal access
// token and a session read the registry's description, byte for byte).
import { BROWSER_ONLY, EVERY_CAPABILITY, PHONE_OFF_FOR_APP_SENTENCE, capabilitySentence, type OwnerCapabilities } from '../src/mcp/mcp.capabilities';
import { McpCapabilitiesService, bindPhoneCallsCheck } from '../src/mcp/mcp.capabilities.service';
import { McpDispatcher } from '../src/mcp/mcp.dispatcher';
import { MCP_VERSIONS, type McpRequestContext } from '../src/mcp/mcp.protocol';
import { MCP_SCOPES } from '../src/mcp/mcp.scopes';
import { MCP_INSTRUCTIONS, MCP_TOOLS } from '../src/mcp/mcp.tools';

const DEFAULT_SCOPES = MCP_SCOPES.filter((s) => s.default).map((s) => s.id);
const CONTRIBUTOR = ['runs:read', 'runs:write', 'runs:delete', 'tasks:read', 'tasks:write', 'fleet:read', 'agent_policies:read', 'agent_policies:write', 'usage:read'];
const oauth = (scopes: readonly string[]) => ({ kind: 'oauth' as const, tokenId: 't', grantId: 'g', clientId: 'client-1', resourceId: 'mcp', scopes: [...scopes] });
const rctx = (credential: unknown): McpRequestContext => ({ version: '2025-06-18', flags: MCP_VERSIONS['2025-06-18'], credential: credential as never });

describe('the capability sentence', () => {
  it('names only what is on, in a fixed order', () => {
    expect(capabilitySentence(BROWSER_ONLY)).toBe("For this user Hexactra can use a real browser on the user's machines, signed in to their sites.");
    expect(capabilitySentence(EVERY_CAPABILITY)).toBe(
      "For this user Hexactra can use a real browser on the user's machines, signed in to their sites, their mail and calendar, their documents and sheets, files (download, read, upload), web search and phone calls.",
    );
    expect(capabilitySentence({ ...BROWSER_ONLY, calendar: true, webSearch: true })).toBe("For this user Hexactra can use a real browser on the user's machines, signed in to their sites, their calendar and web search.");
    expect(capabilitySentence({ ...BROWSER_ONLY, browser: false })).toBe('');
  });
});

describe('McpCapabilitiesService', () => {
  type Row = { capabilities: string[] };
  const make = (o: { rows?: Row[] | 'throws'; files?: boolean | 'throws'; web?: { system: boolean; user: boolean; candidates: number } | 'throws'; limits?: Record<string, boolean> | 'throws' } = {}) => {
    const findMany = jest.fn(async () => {
      if (o.rows === 'throws') throw new Error('db down');
      return o.rows ?? [];
    });
    const prisma = { forUser: () => ({ connection: { findMany } }) };
    const agentFiles = { available: async () => (o.files === 'throws' ? Promise.reject(new Error('x')) : (o.files ?? false)) };
    const web = o.web;
    const webSearch = {
      system: async () => (web === 'throws' ? Promise.reject(new Error('x')) : { enabled: web?.system ?? false }),
      userSettings: async () => ({ enabled: web !== 'throws' && (web?.user ?? false) }),
      candidates: jest.fn(async () => Array.from({ length: web === 'throws' ? 0 : (web?.candidates ?? 0) }, () => ({ provider: 'p' }))),
    };
    const apps = { limits: jest.fn(async () => (o.limits === 'throws' ? Promise.reject(new Error('x')) : { allowConnections: true, allowWebSearch: true, allowFiles: true, ...(o.limits ?? {}) })) };
    const svc = McpCapabilitiesService.with({ prisma: prisma as never, webSearch: webSearch as never, agentFiles: agentFiles as never, apps: apps as never });
    return { svc, findMany, webSearch, apps };
  };
  const ON = { rows: [{ capabilities: ['mail_read', 'mail_send'] }, { capabilities: ['calendar_read', 'docs_read', 'not_a_capability'] }], files: true, web: { system: true, user: true, candidates: 1 } };

  afterEach(() => bindPhoneCallsCheck(null));

  it('reads what is switched on for the owner', async () => {
    const { svc } = make(ON);
    expect(await svc.of('u1', null, null)).toEqual<OwnerCapabilities>({ browser: true, mail: true, calendar: true, documents: true, files: true, webSearch: true, phone: false });
  });

  it("follows the app's own limits: connections, web search and files off for the app are left out, and nothing is read for them", async () => {
    const { svc, findMany, webSearch } = make({ ...ON, limits: { allowConnections: false, allowWebSearch: false, allowFiles: false } });
    expect(await svc.of('u1', null, 'client-1')).toEqual({ ...BROWSER_ONLY });
    expect(findMany).not.toHaveBeenCalled();
    expect(webSearch.candidates).not.toHaveBeenCalled();
  });

  it('web search needs both switches and a usable provider', async () => {
    expect((await make({ web: { system: true, user: false, candidates: 1 } }).svc.of('u1', null, null)).webSearch).toBe(false);
    expect((await make({ web: { system: true, user: true, candidates: 0 } }).svc.of('u1', null, null)).webSearch).toBe(false);
  });

  it('fails closed: every read that throws leaves its capability out; an unknown user is the browser only', async () => {
    const { svc } = make({ rows: 'throws', files: 'throws', web: 'throws' });
    expect(await svc.of('u1', null, null)).toEqual({ ...BROWSER_ONLY });
    expect(await make(ON).svc.of(undefined, null, null)).toEqual({ ...BROWSER_ONLY });
    expect(await new McpCapabilitiesService().of('u1', null, 'client-1')).toEqual({ ...BROWSER_ONLY });
  });

  it('phone calls only once the voice feature binds its check, and only on a clear yes', async () => {
    const { svc } = make();
    expect((await svc.of('u1', null, null)).phone).toBe(false);
    const check = jest.fn(async () => true);
    bindPhoneCallsCheck(check);
    expect((await svc.of('u1', 'o1', null)).phone).toBe(true);
    expect(check).toHaveBeenCalledWith('u1', 'o1', null);
    bindPhoneCallsCheck(async () => Promise.reject(new Error('x')));
    expect((await svc.of('u1', null, null)).phone).toBe(false);
  });

  it("through an app, phone calls need its allowCalls (E64.21): off by default, and the description names the switch", async () => {
    bindPhoneCallsCheck(async () => true);
    // A new app: allowCalls is off.
    const off = await make({ limits: { allowCalls: false } }).svc.of('u1', null, 'client-1');
    expect(off.phone).toBe(false);
    expect(off.phoneOffForApp).toBe(true);
    expect(capabilitySentence(off)).toBe(`For this user Hexactra can use a real browser on the user's machines, signed in to their sites. ${PHONE_OFF_FOR_APP_SENTENCE}`);
    const on = await make({ limits: { allowCalls: true } }).svc.of('u1', null, 'client-1');
    expect(on.phone).toBe(true);
    expect(on.phoneOffForApp).toBeUndefined();
    // The owner's phone off: nothing is said about the app's switch.
    bindPhoneCallsCheck(async () => false);
    const ownerOff = await make({ limits: { allowCalls: false } }).svc.of('u1', null, 'client-1');
    expect(ownerOff).toEqual({ ...BROWSER_ONLY, phone: false });
    // Limits that cannot be read: no phone, and the check is not asked.
    const check = jest.fn(async () => true);
    bindPhoneCallsCheck(check);
    expect((await make({ limits: 'throws' }).svc.of('u1', null, 'client-1')).phone).toBe(false);
    expect(check).not.toHaveBeenCalled();
  });
});

describe('tools/list descriptions per caller (E64.20)', () => {
  const list = async (credential: unknown, caps?: OwnerCapabilities) => {
    const capabilities = caps ? { of: jest.fn(async () => caps) } : undefined;
    const d = new McpDispatcher({ httpAdapter: { getInstance: () => ({}) } } as never, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, capabilities as never);
    const out = await d.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, rctx(credential), 'Bearer x', undefined, { userId: 'u1', userPermissions: CONTRIBUTOR });
    return { tools: (out!.body.result as { tools: Array<{ name: string; description: string }> }).tools, capabilities };
  };

  it("an OAuth app reads run_goal and task_run with this owner's capabilities; every other tool keeps its description", async () => {
    const { tools, capabilities } = await list(oauth(DEFAULT_SCOPES), { ...BROWSER_ONLY, mail: true, calendar: true, webSearch: true });
    const goal = tools.find((t) => t.name === 'run_goal')!.description;
    expect(goal).toMatch(/^Give Hexactra a goal in plain words/);
    expect(goal).toContain('their mail and calendar and web search.');
    expect(goal).not.toMatch(/phone|files \(/);
    expect(tools.find((t) => t.name === 'task_run')!.description).toContain('their mail and calendar and web search.');
    for (const t of tools.filter((x) => x.name !== 'run_goal' && x.name !== 'task_run')) expect([t.name, t.description]).toEqual([t.name, MCP_TOOLS.find((x) => x.name === t.name)!.description]);
    expect(capabilities!.of).toHaveBeenCalledWith('u1', null, 'client-1');
  });

  it('a personal access token and a session read the registry description, and the capabilities are never read for them', async () => {
    for (const credential of [{ kind: 'pat', tokenId: 'p' }, { kind: 'jwt' }]) {
      const { tools, capabilities } = await list(credential, EVERY_CAPABILITY);
      expect(tools.map((t) => t.name)).toEqual(MCP_TOOLS.filter((t) => !t.visibility && !t.feature).map((t) => t.name));
      for (const t of tools) expect([t.name, t.description]).toEqual([t.name, MCP_TOOLS.find((x) => x.name === t.name)!.description]);
      expect(capabilities!.of).not.toHaveBeenCalled();
    }
    expect(MCP_INSTRUCTIONS).not.toMatch(/give it a goal/);
  });

  it('without the service an OAuth app reads the browser only', async () => {
    const { tools } = await list(oauth(DEFAULT_SCOPES));
    expect(tools.find((t) => t.name === 'run_goal')!.description).toContain(capabilitySentence(BROWSER_ONLY));
  });
});
