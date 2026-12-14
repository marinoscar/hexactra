// The guard of one rule (E50.17, #987): a tool that is set up and switched on is always available. For one owner with a Google account (mail
// on, calendar off), a paused Microsoft account and an MCP server with one `read`, one `write` and one `off` tool, every kind of run (a task
// run, a one-off run, a chat's run) and the chat's own model are offered exactly what is switched on: no task or chat list decides it, and
// flipping a switch changes exactly that tool in the next run. Switched on is used (E58.6): a write runs without a question. Named in both
// AGENTS.md files as the test that proves the rule; `runConnections` (and, with E50.7, `web-availability.ts`) implement it.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { AgentFilesService } from '../src/agent-files/agent-files.service';
import { chatConnectionTools } from '../src/chat/chat-connection-tools';
import { chatWebTools } from '../src/chat/chat-web-tools';
import { SecretBytes } from '../src/secrets/secrets-provider.port';
import { SERVICE_CREDENTIAL_PORT, type ServiceCredentialPort } from '../src/service-credentials/service-credential.port';
import { WebFetchService } from '../src/web-search/fetch/web-fetch.service';
import { credentialRefOf } from '../src/web-search/search-provider';
import { WebSearchAdminService } from '../src/web-search/web-search-admin.service';
import { WebSearchService } from '../src/web-search/web-search.service';
import { ChatService } from '../src/chat/chat.service';
import { ConnectionApps } from '../src/connections/connection-apps.service';
import { ConnectionCapabilities } from '../src/connections/connection-capabilities.service';
import { McpCatalogService } from '../src/connections/mcp/mcp-catalog.service';
import { McpConnectionsService } from '../src/connections/mcp/mcp-connections.service';
import { createApp } from '../src/main';
import { RunStopSignal } from '../src/runner/stop-signal';
import { connectionKit, fakeFabric, login, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { FakeMcpServer } from './support/fake-mcp-server';
import { memoryObjects } from './support/fake-file-downloads';
import { fakeVoiceDeps, type FakeVoice } from './support/fake-voice-deps';

const savedKey = process.env.SECRETS_ENCRYPTION_KEY;
process.env.SECRETS_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString('base64');
let app: NestFastifyApplication;
let kit: Kit;
let adminId: string;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const servers: FakeMcpServer[] = [];
const extra: string[] = [];
/** The agent file store the runs are wired with (E57.12): absent until the files block sets it, so the runs above it are built as before. */
let agentFiles: AgentFilesService | undefined;
/** The phone the runs are wired with (E64.10): absent until the phone block sets it, so the runs above it are built as before. */
let voice: FakeVoice | undefined;

beforeAll(async () => {
  const start = RunStopSignal.start.bind(RunStopSignal);
  jest.spyOn(RunStopSignal, 'start').mockImplementation((source) => {
    const signal = start(source);
    stopSignals.push(signal);
    return signal;
  });
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  kit = connectionKit(app);
  adminId = await login(app, `taa-admin-${stamp}@example.test`);
  await app.get(ConnectionApps, { strict: false }).saveMcp(adminId, { enabled: true, allowedHosts: [], blockedHosts: [] });
});
afterAll(async () => {
  await app.get(ConnectionApps, { strict: false }).saveMcp(adminId, { enabled: false, allowedHosts: [], blockedHosts: [] });
  await kit?.prisma.connection.deleteMany({ where: { id: { in: extra } } });
  await kit?.cleanup();
  await Promise.all(servers.map((s) => s.stop()));
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await app?.close();
  if (savedKey === undefined) delete process.env.SECRETS_ENCRYPTION_KEY;
  else process.env.SECRETS_ENCRYPTION_KEY = savedKey;
});

const MAIL_READ_TOOLS = ['mail_search', 'mail_read'];
const CALENDAR_TOOLS = ['calendar_list', 'calendar_free_busy', 'calendar_create_event', 'calendar_update_event', 'calendar_delete_event'];
const MCP_READ = 'notes__search_notes';
const MCP_WRITE = 'notes__add_note';
const MCP_OFF = 'notes__wipe_notes';
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];

/** The owner: Google (mail read and send on, calendar off), a paused Microsoft account with everything on, an MCP server read / write / off. */
async function owner(name: string) {
  const userId = await login(app, `taa-${name}-${stamp}@example.test`);
  const google = await kit.connect(userId, 'Work', ['mail_read', 'mail_send']);
  const microsoft = await kit.prisma.connection.create({
    data: { userId, provider: 'microsoft', accountId: `ms-${name}-${stamp}`, accountEmail: `ms-${name}@example.test`, label: 'Office', capabilities: ['mail_read', 'mail_send', 'calendar_read', 'calendar_write', 'docs_read'], grantedScopes: [], status: 'paused' },
  });
  extra.push(microsoft.id);
  const server = await new FakeMcpServer({
    tools: [
      { name: 'search_notes', description: 'Search the notes.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, annotations: { readOnlyHint: true } },
      { name: 'add_note', description: 'Adds a note.', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
      { name: 'wipe_notes', description: 'Deletes every note.', inputSchema: { type: 'object', properties: {} } },
    ],
  }).start();
  servers.push(server);
  const added = await app.get(McpConnectionsService).add(userId, { url: server.url, label: 'Notes', auth: { kind: 'none' } });
  const mcpId = added.connection!.id;
  extra.push(mcpId);
  const catalog = app.get(McpCatalogService);
  const toolIds = new Map((await catalog.list(userId, mcpId)).tools.map((t) => [t.name, t.id]));
  const setMode = (tool: string, mode: 'off' | 'read' | 'write') => catalog.setMode(userId, mcpId, toolIds.get(tool)!, mode);
  await setMode('search_notes', 'read');
  await setMode('add_note', 'write');
  // A task with no connection list and no web search field: there is nothing to tick.
  const db = kit.prisma.forUser({ userId });
  const task = await db.task.create({ data: { userId, name: `Task ${name}`, goal: 'Do the errand', confirmRiskyActions: false } });
  const chat = await app.get(ChatService, { strict: false }).create(userId, {} as never);
  return { userId, db, google, microsoft, mcpId, server, setMode, task, chat };
}
type Owner = Awaited<ReturnType<typeof owner>>;

type Kind = 'task run' | 'one-off run' | "chat's run";
/** One run of the given kind, advanced once with a model that finishes: the names it was offered in its first round. */
async function offered(o: Owner, kind: Kind, calls: Call[][] = [[FINISH]]) {
  const data = kind === 'task run' ? { taskId: o.task.id, trigger: 'manual' as const } : kind === 'one-off run' ? { trigger: 'manual' as const } : { conversationId: o.chat.id, trigger: 'chat' as const };
  const run = await o.db.run.create({ data: { userId: o.userId, goal: 'Do the errand', ...data } });
  const model = scriptedModel(calls);
  const runner = kit.runner(model, fakeFabric());
  // Web search (E50.7): the real services, as in the application. Only an owner with a key has a provider set up.
  runner.webSearch = app.get(WebSearchService, { strict: false });
  runner.webFetch = app.get(WebFetchService, { strict: false });
  if (agentFiles) runner.agentFiles = agentFiles;
  if (voice) runner.voice = voice.deps;
  const outcome = await runner.advance(run.id, o.userId, null);
  return { names: model.offered[0]!, run, outcome, model };
}

/** The read tools the chat's own model is offered (it never has a write tool or an MCP tool). */
async function chatModelTools(o: Owner): Promise<string[]> {
  const got = await chatConnectionTools({ prisma: kit.prisma, connections: app.get(ConnectionCapabilities) }, { userId: o.userId, orgId: null, conversationId: o.chat.id }, () => undefined);
  return got.tools.map((t) => (t as unknown as { tool?: { name: string }; name?: string }).tool?.name ?? (t as unknown as { name: string }).name);
}

describe('a tool that is set up and switched on is always available (E50.17)', () => {
  let o: Owner;
  beforeAll(async () => {
    o = await owner('main');
  });

  it.each<Kind>(['task run', 'one-off run', "chat's run"])('a %s is offered exactly what is switched on', async (kind) => {
    const { names, run } = await offered(o, kind);
    expect(names).toEqual(expect.arrayContaining([...MAIL_READ_TOOLS, 'mail_send', MCP_READ, MCP_WRITE]));
    for (const n of [...CALENDAR_TOOLS, MCP_OFF]) expect(names).not.toContain(n);
    // Nothing of the paused Microsoft account: not in the run's connections at all.
    const snapshot = JSON.stringify((await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } })).policySnapshot);
    expect(snapshot).toContain('"Work"');
    expect(snapshot).toContain('"Notes"');
    expect(snapshot).not.toContain('"Office"');
  });

  it("the chat's own model reads with exactly the read tools switched on", async () => {
    const names = await chatModelTools(o);
    expect(names).toEqual(MAIL_READ_TOOLS);
  });

  it('the task has no connection list and no field to tick, and the result is the same', async () => {
    expect(await kit.prisma.taskConnection.count({ where: { taskId: o.task.id } })).toBe(0);
    expect(await kit.prisma.conversationConnection.count({ where: { conversationId: o.chat.id } })).toBe(0);
    const res = await app.get(ChatService, { strict: false }).get(o.userId, o.chat.id);
    expect(res.connections).toEqual([]);
  });

  it('flipping each switch off removes exactly that tool from the next run, and on brings it back', async () => {
    const base = (await offered(o, 'task run')).names;
    const diff = (next: string[]) => ({ gone: base.filter((n) => !next.includes(n)), added: next.filter((n) => !base.includes(n)) });

    // The MCP read tool off, then back on.
    await o.setMode('search_notes', 'off');
    expect(diff((await offered(o, 'task run')).names)).toEqual({ gone: [MCP_READ], added: [] });
    await o.setMode('search_notes', 'read');
    expect(diff((await offered(o, 'task run')).names)).toEqual({ gone: [], added: [] });

    // The MCP off tool switched on, then off again.
    await o.setMode('wipe_notes', 'read');
    expect(diff((await offered(o, 'task run')).names)).toEqual({ gone: [], added: [MCP_OFF] });
    await o.setMode('wipe_notes', 'off');

    // Google's send off: only the send goes.
    await kit.prisma.connection.update({ where: { id: o.google.id }, data: { capabilities: ['mail_read'] } });
    expect(diff((await offered(o, 'task run')).names).gone).toEqual(['mail_send']);
    await kit.prisma.connection.update({ where: { id: o.google.id }, data: { capabilities: ['mail_read', 'mail_send'] } });
    expect(diff((await offered(o, 'task run')).names)).toEqual({ gone: [], added: [] });

    // The Microsoft account resumed: its calendar is offered; paused again: gone.
    await kit.prisma.connection.update({ where: { id: o.microsoft.id }, data: { status: 'active' } });
    const resumed = await offered(o, 'one-off run');
    expect(resumed.names).toEqual(expect.arrayContaining(['calendar_list', 'calendar_create_event']));
    await kit.prisma.connection.update({ where: { id: o.microsoft.id }, data: { status: 'paused' } });
    for (const n of CALENDAR_TOOLS) expect((await offered(o, 'one-off run')).names).not.toContain(n);

    // Google paused: none of its tools, the MCP server's stay.
    await kit.prisma.connection.update({ where: { id: o.google.id }, data: { status: 'paused' } });
    const paused = (await offered(o, 'task run')).names;
    for (const n of [...MAIL_READ_TOOLS, 'mail_send']) expect(paused).not.toContain(n);
    expect(paused).toEqual(expect.arrayContaining([MCP_READ, MCP_WRITE]));
    await kit.prisma.connection.update({ where: { id: o.google.id }, data: { status: 'active' } });
    expect(await chatModelTools(o)).toEqual(MAIL_READ_TOOLS);
  });

  it('switched on is used (E58.6): a write runs without a question and sends once', async () => {
    const calls = o.server.calls().length;
    const sent = kit.fake.account(o.google.id).sent.length;
    const mcpWrite = await offered(o, 'task run', [[[MCP_WRITE, { title: 'A note' }], FINISH]]);
    expect(mcpWrite.outcome).toBe('succeeded');
    expect(await kit.prisma.question.count({ where: { runId: mcpWrite.run.id } })).toBe(0);
    expect(o.server.calls()).toHaveLength(calls + 1);

    const send = await offered(o, "chat's run", [[['mail_send', { connection: 'Work', draft_id: null, to: ['person-b@example.test'], cc: null, bcc: null, subject: 'Hi', body: 'Hello', reply_to_message_id: null, attachments: null }], FINISH]]);
    expect(send.outcome).toBe('succeeded');
    expect(await kit.prisma.question.count({ where: { runId: send.run.id } })).toBe(0);
    expect(kit.fake.account(o.google.id).sent).toHaveLength(sent + 1);
  });

  it("never offers another user's connection", async () => {
    const stranger = await login(app, `taa-stranger-${stamp}@example.test`);
    await kit.connect(stranger, 'Theirs', ['mail_read', 'calendar_read', 'calendar_write']);
    const { names, run } = await offered(o, 'task run');
    for (const n of CALENDAR_TOOLS) expect(names).not.toContain(n);
    expect(JSON.stringify((await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } })).policySnapshot)).not.toContain('"Theirs"');
  });

  // E50.7 (#977): web search follows the same rule (`host/web-availability.ts`): set up (a provider with a usable key) and switched on (the
  // deployment's switch and the owner's) means offered, with no task field.
  describe('web search (E50.7)', () => {
    const WEB = ['web_search', 'web_fetch'];
    let w: Owner;
    const web = () => app.get(WebSearchService, { strict: false });
    const setUserSwitch = async (enabled: boolean) => {
      await kit.prisma.userSettings.upsert({ where: { userId: w.userId }, create: { userId: w.userId, value: { webSearch: { enabled } } }, update: { value: { webSearch: { enabled } } } });
    };
    const setDeploymentSwitch = (enabled: boolean) => app.get(WebSearchAdminService, { strict: false }).save(adminId, { enabled });
    const chatWeb = async () => (await chatWebTools({ webSearch: web(), webFetch: app.get(WebFetchService, { strict: false }) }, { userId: w.userId, orgId: null, conversationId: w.chat.id }, () => undefined)).map((t) => (t as unknown as { tool?: { name: string }; name?: string }).tool?.name ?? (t as unknown as { name: string }).name);
    beforeAll(async () => {
      w = await owner('web');
      // The owner's own Brave key (the user tier): the provider is set up for them, and for nobody else.
      await app.get<ServiceCredentialPort>(SERVICE_CREDENTIAL_PORT, { strict: false }).set(credentialRefOf('brave'), 'user', { userId: w.userId, orgId: null }, SecretBytes.from('BSAtoolsalwaysavailable0000'));
      web().invalidate();
    });
    afterAll(async () => {
      await setDeploymentSwitch(true);
      await app.get<ServiceCredentialPort>(SERVICE_CREDENTIAL_PORT, { strict: false }).delete(credentialRefOf('brave'), 'user', { userId: w.userId, orgId: null });
    });

    it.each<Kind>(['task run', 'one-off run', "chat's run"])('a %s is offered web_search and web_fetch when a provider is set up and both switches are on, with no task field', async (kind) => {
      const { names, run } = await offered(w, kind);
      expect(names).toEqual(expect.arrayContaining(WEB));
      // The connections are offered as before, and web_search comes after the MCP tools and before finish.
      expect(names.indexOf('web_search')).toBeGreaterThan(names.indexOf(MCP_WRITE));
      expect(names.indexOf('finish')).toBeGreaterThan(names.indexOf('web_fetch'));
      expect((await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } })).policySnapshot).toMatchObject({ web: { search: true, fetch: true, maxCalls: 30 } });
    });

    it('the chat model is offered web_search and web_fetch too', async () => {
      expect(await chatWeb()).toEqual(WEB);
    });

    it('an owner without a provider set up is offered neither', async () => {
      for (const n of WEB) expect((await offered(o, 'task run')).names).not.toContain(n);
    });

    it("the deployment or the user switch off removes web_search from the next run, and on brings it back", async () => {
      await setUserSwitch(false);
      web().invalidate();
      for (const n of WEB) expect((await offered(w, 'task run')).names).not.toContain(n);
      expect(await chatWeb()).toEqual([]);
      await setUserSwitch(true);
      expect((await offered(w, 'task run')).names).toEqual(expect.arrayContaining(WEB));

      await setDeploymentSwitch(false);
      for (const n of WEB) expect((await offered(w, 'one-off run')).names).not.toContain(n);
      expect(await chatWeb()).toEqual([]);
      await setDeploymentSwitch(true);
      expect((await offered(w, 'one-off run')).names).toEqual(expect.arrayContaining(WEB));
    });

    it('a switch flipped mid-run does not change what that run is offered: the snapshot decides, and the service refuses the call', async () => {
      const run = await w.db.run.create({ data: { userId: w.userId, goal: 'Look it up', taskId: w.task.id, trigger: 'manual' } });
      const model = scriptedModel([[['web_search', { query: 'opening hours', count: null, freshness: null, site: null }], FINISH]]);
      const runner = kit.runner(model, fakeFabric());
      runner.webSearch = web();
      runner.webFetch = app.get(WebFetchService, { strict: false });
      // The snapshot is taken at the run's first advance, with the switch on; the owner switches it off before the job runs.
      await runner.policySnapshot(w.db, { ...run, task: { policyRef: null } } as never, { log: [], chunks: 0 } as never, null);
      await setUserSwitch(false);
      web().invalidate();
      await runner.advance(run.id, w.userId, null);
      await setUserSwitch(true);
      expect(model.offered[0]).toEqual(expect.arrayContaining(WEB));
      expect(model.outputs[0]).toBe('Web search is not set up. Use the browser if the goal needs it.');
    });
  });
  // E57.12 (#1146): agent files follow the same rule (`host/files-availability.ts`): set up (the deployment has storage) and switched on
  // (`files.enabled`) means offered to every run and chat of the owner, with no task field. Availability is not approval.
  describe('agent files (E57.12)', () => {
    const FILES = ['files_list', 'file_info', 'file_read', 'file_view', 'wait_for_download', 'save_dialog_accept', 'save_page_pdf', 'download_url', 'upload_file', 'document_create', 'file_delete'];
    // E57.21: with files on, an account with mail reading on also offers saving an attachment into agent storage.
    const WITH_FILES = ['mail_attachment_save', ...FILES];
    type Internals = { objects?: unknown; systemSettings?: unknown };
    let saved: Internals;
    let enabled = true;
    let storage: boolean;
    const store = memoryObjects();
    beforeAll(() => {
      agentFiles = app.get(AgentFilesService, { strict: false });
      const internals = agentFiles as unknown as Internals;
      saved = { objects: internals.objects, systemSettings: internals.systemSettings };
      storage = true;
      Object.defineProperty(internals, 'objects', { configurable: true, get: () => (storage ? store : undefined) });
      internals.systemSettings = { getNamespace: async (key: string) => (key === 'files' ? { enabled } : undefined) };
    });
    afterAll(() => {
      Object.defineProperty(agentFiles as unknown as Internals, 'objects', { configurable: true, writable: true, value: saved.objects });
      (agentFiles as unknown as Internals).systemSettings = saved.systemSettings;
      agentFiles = undefined;
    });
    beforeEach(() => {
      enabled = true;
      storage = true;
    });

    it.each<Kind>(['task run', 'one-off run', "chat's run"])('a %s is offered the file tools while files are switched on, with no task field', async (kind) => {
      const { names, run } = await offered(o, kind);
      expect(names.filter((n) => FILES.includes(n))).toEqual(FILES);
      expect(names.indexOf('mail_attachment_save')).toBe(names.indexOf('mail_attachment_to_browser') + 1);
      // The connections are offered as before; the file tools come after the MCP tools and before finish.
      expect(names).toEqual(expect.arrayContaining([...MAIL_READ_TOOLS, 'mail_send', MCP_READ, MCP_WRITE]));
      expect(names.indexOf('files_list')).toBeGreaterThan(names.indexOf(MCP_WRITE));
      expect(names.indexOf('finish')).toBeGreaterThan(names.indexOf('file_delete'));
      expect((await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } })).policySnapshot).toMatchObject({ files: { on: true } });
    });

    it('the switch off, or a deployment without storage, removes exactly the file tools from the next run, and on brings them back', async () => {
      const base = (await offered(o, 'task run')).names;
      const diff = (next: string[]) => ({ gone: base.filter((n) => !next.includes(n)), added: next.filter((n) => !base.includes(n)) });
      enabled = false;
      const off = await offered(o, 'task run');
      expect(diff(off.names)).toEqual({ gone: WITH_FILES, added: [] });
      expect((await kit.prisma.run.findFirstOrThrow({ where: { id: off.run.id } })).policySnapshot).not.toHaveProperty('files');
      enabled = true;
      expect(diff((await offered(o, "chat's run")).names)).toEqual({ gone: [], added: [] });
      storage = false;
      expect(diff((await offered(o, 'one-off run')).names)).toEqual({ gone: WITH_FILES, added: [] });
      storage = true;
      expect(diff((await offered(o, 'one-off run')).names)).toEqual({ gone: [], added: [] });
    });

    it('nothing else decides it: a task that never opens a browser still has the store tools, and no task or chat field names a file tool', async () => {
      const task = await o.db.task.create({ data: { userId: o.userId, name: 'No browser', goal: 'Do the errand', needsBrowser: 'never', confirmRiskyActions: false } });
      const run = await o.db.run.create({ data: { userId: o.userId, goal: 'Do the errand', taskId: task.id, trigger: 'manual' } });
      const model = scriptedModel([[FINISH]]);
      const runner = kit.runner(model, fakeFabric());
      runner.agentFiles = agentFiles;
      await runner.advance(run.id, o.userId, null);
      expect(model.offered[0]!.filter((n) => FILES.includes(n))).toEqual(['files_list', 'file_info', 'file_read', 'file_view', 'document_create', 'file_delete']);
    });

    it('a switch flipped mid-run does not change what that run is offered: the snapshot decides, and the store refuses the call', async () => {
      const run = await o.db.run.create({ data: { userId: o.userId, goal: 'List the files', taskId: o.task.id, trigger: 'manual' } });
      const model = scriptedModel([[['files_list', { source: null, from_this_job: null }], FINISH]]);
      const runner = kit.runner(model, fakeFabric());
      runner.agentFiles = agentFiles;
      await runner.policySnapshot(o.db, { ...run, task: { policyRef: null } } as never, { log: [], chunks: 0 } as never, null);
      enabled = false;
      await runner.advance(run.id, o.userId, null);
      expect(model.offered[0]).toEqual(expect.arrayContaining(FILES));
      expect(model.outputs[0]).toBe('Agent files are switched off. Tell the owner.');
    });

    it.each<Kind>(['task run', 'one-off run', "chat's run"])("E57.19: a %s is offered file_get while files are on and an account's Documents read switch is on; either switch off removes exactly it", async (kind) => {
      const grant = (capabilities: string[]) => kit.prisma.connection.update({ where: { id: o.google.id }, data: { capabilities, grantedScopes: capabilities } });
      const DOCS = ['docs_search', 'docs_read', 'sheet_read', 'file_get'];
      try {
        // The owner has no Documents switch on: the tool is not there, whatever else is.
        const before = (await offered(o, kind)).names;
        expect(before).not.toContain('file_get');
        await grant(['mail_read', 'mail_send', 'docs_read']);
        const on = (await offered(o, kind)).names;
        expect(on.filter((n) => !before.includes(n))).toEqual(DOCS);
        // With the document reads, before the MCP tools and the file tools.
        expect(on.indexOf('file_get')).toBeGreaterThan(on.indexOf('sheet_read'));
        expect(on.indexOf('file_get')).toBeLessThan(on.indexOf('files_list'));
        // Files off: the document reads stay, `file_get` goes with the file tools.
        enabled = false;
        const filesOff = (await offered(o, kind)).names;
        expect(on.filter((n) => !filesOff.includes(n))).toEqual(['mail_attachment_save', 'file_get', ...FILES]);
        enabled = true;
        // The Documents switch off again: back to where it started.
        await grant(['mail_read', 'mail_send']);
        expect((await offered(o, kind)).names).toEqual(before);
      } finally {
        await grant(['mail_read', 'mail_send']);
      }
    });

    it("never offers another owner's file: the store is scoped to the run's owner", async () => {
      const { Readable } = require('node:stream') as typeof import('node:stream');
      const stranger = await login(app, `taa-files-stranger-${stamp}@example.test`);
      const theirs = await agentFiles!.put({ userId: stranger }, { source: 'owner', name: 'theirs.csv' }, Readable.from([Buffer.from('x')]));
      const { model } = await offered(o, 'task run', [[['files_list', { source: null, from_this_job: null }], ['file_info', { file: theirs.handle }], ['file_delete', { file: theirs.handle }], FINISH]]);
      expect(model.outputs[0]).toBe('There are no files in agent storage.');
      expect(model.outputs[1]).toBe('There is no such file in agent storage. Use files_list to see the files and their handles.');
      expect(model.outputs[2]).toBe(model.outputs[1]);
      expect((await agentFiles!.get({ userId: stranger }, theirs.id)).state).toBe('ready');
    });
  });

  describe('the phone (E64.10)', () => {
    beforeAll(() => {
      voice = fakeVoiceDeps(app);
    });
    afterAll(() => {
      voice = undefined;
    });

    it.each<Kind>(['task run', 'one-off run', "chat's run"])('a %s is offered phone_call while the phone is set up and switched on, with no task field', async (kind) => {
      voice!.setPhone(true);
      const { names, run } = await offered(o, kind);
      expect(names).toContain('phone_call');
      // After the MCP tools and before finish; the connections as before.
      expect(names).toEqual(expect.arrayContaining([...MAIL_READ_TOOLS, 'mail_send', MCP_READ, MCP_WRITE]));
      expect(names.indexOf('phone_call')).toBeGreaterThan(names.indexOf(MCP_WRITE));
      expect(names.indexOf('finish')).toBeGreaterThan(names.indexOf('phone_call'));
      expect((await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } })).policySnapshot).toMatchObject({ voice: { on: true } });
    });

    it("the owner's Phone switch off: the next run is offered exactly the same tools without phone_call, and nothing on its snapshot", async () => {
      voice!.setPhone(true);
      const on = (await offered(o, 'task run')).names;
      voice!.setPhone(false);
      const { names, run } = await offered(o, 'task run');
      expect(names).toEqual(on.filter((n) => n !== 'phone_call'));
      expect(((await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } })).policySnapshot as { voice?: unknown }).voice).toBeUndefined();
      voice!.setPhone(true);
    });
  });
});
