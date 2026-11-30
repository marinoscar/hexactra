// Files through mail and added MCP servers in a real run (E57.21, #1155), against a real database, a scripted model, the capability double
// (`FakeCapabilityProvider`) and an in-process fake MCP server, with agent files on over an in-memory object store:
//   * mail_attachment_save streams an attachment into agent storage (source mail) under a handle; reading is free;
//   * mail_send and mail_draft attach a stored file by its handle: the card names it (name, size, origin), the send still asks, its bytes are
//     read only after the approval, and a file over the per-message limit is refused BEFORE anything is asked;
//   * an MCP result's images and blobs are stored (source mcp) and named by handle; a resource link is listed, never fetched;
//   * a write tool's base64 field gets a stored file's content only after the owner approved; a read tool, or an ordinary string field,
//     gets the handle as plain text.
// No real Google or Microsoft account and no remote MCP server are used.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from '@nestjs/common';

import { AgentFilesService } from '../src/agent-files/agent-files.service';
import { ConnectionApps } from '../src/connections/connection-apps.service';
import { McpCatalogService } from '../src/connections/mcp/mcp-catalog.service';
import { McpConnectionsService } from '../src/connections/mcp/mcp-connections.service';
import { createApp } from '../src/main';
import { OutboundHttp } from '../src/oauth-client';
import { RunStopSignal } from '../src/runner/stop-signal';
import { installMemoryTracing } from './helpers/otel-memory';
import { connectionKit, fakeFabric, login, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { memoryObjects } from './support/fake-file-downloads';
import { FakeMcpServer, type FakeTool } from './support/fake-mcp-server';

const savedKey = process.env.SECRETS_ENCRYPTION_KEY;
process.env.SECRETS_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString('base64');

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const MB = 1024 * 1024;

let app: NestFastifyApplication;
let kit: Kit;
let adminId: string;
let agentFiles: AgentFilesService;
let saved: { objects?: unknown; systemSettings?: unknown };
let filesSettings: Record<string, unknown> = {};
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const servers: FakeMcpServer[] = [];
const created: string[] = [];
const tracing = installMemoryTracing();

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
  adminId = await login(app, `cf-admin-${stamp}@example.test`);
  await app.get(ConnectionApps, { strict: false }).saveMcp(adminId, { enabled: true, allowedHosts: [], blockedHosts: [] });
  agentFiles = app.get(AgentFilesService, { strict: false });
  const internals = agentFiles as unknown as typeof saved;
  saved = { objects: internals.objects, systemSettings: internals.systemSettings };
  internals.objects = memoryObjects();
  internals.systemSettings = { getNamespace: async () => filesSettings };
});
afterAll(async () => {
  Object.assign(agentFiles as unknown as object, saved);
  await app.get(ConnectionApps, { strict: false }).saveMcp(adminId, { enabled: false, allowedHosts: [], blockedHosts: [] });
  await kit?.prisma.connection.deleteMany({ where: { id: { in: created } } });
  await kit?.cleanup();
  await Promise.all(servers.map((s) => s.stop()));
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await app?.close();
  tracing.uninstall();
  if (savedKey === undefined) delete process.env.SECRETS_ENCRYPTION_KEY;
  else process.env.SECRETS_ENCRYPTION_KEY = savedKey;
});
afterEach(() => {
  filesSettings = {};
});

const ALL = ['mail_read', 'mail_send', 'mail_modify', 'calendar_read', 'calendar_write', 'docs_read', 'docs_write'];
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];

async function user(name: string) {
  const userId = await login(app, `cf-${name}-${stamp}@example.test`);
  return { userId, db: kit.prisma.forUser({ userId }) };
}

async function mailSetup(name: string) {
  const { userId, db } = await user(name);
  const conn = await kit.connect(userId, 'Work', ALL);
  const task = await db.task.create({ data: { userId, name: `Task ${name}`, goal: 'Email the owner the invoice', needsBrowser: 'never', confirmRiskyActions: false } });
  const run = await db.run.create({ data: { userId, taskId: task.id, trigger: 'manual', goal: task.goal } });
  return { userId, db, run, conn, account: kit.fake.account(conn.id) };
}

/** A runner with agent files on (as the application binds them). */
const runnerOf = (model: ReturnType<typeof scriptedModel>) => {
  const runner = kit.runner(model, fakeFabric());
  runner.agentFiles = agentFiles;
  return runner;
};

/** A file in the owner's agent storage, as a download would have left it. */
const stored = (userId: string, name: string, bytes: Buffer) => agentFiles.put({ userId }, { source: 'download', name, origin: 'bank.example.test' }, Readable.from([bytes]));

const SEND = (attachments: unknown[] | null, to = ['owner@example.test']): Call => ['mail_send', { connection: null, draft_id: null, to, cc: null, bcc: null, subject: 'Invoice March', body: 'Attached.', reply_to_message_id: null, attachments }];

describe('mail_attachment_save', () => {
  it('streams a 20 MB attachment into agent storage with the right sha256, without asking, and names it by handle', async () => {
    const r = await mailSetup('save');
    const size = 20 * MB;
    const content = Buffer.alloc(size, 7);
    content.write('%PDF-1.7 invoice', 0);
    const m = r.account.addMessage({ subject: 'Your invoice', attachments: [{ id: 'att-inv', filename: 'invoice-march.pdf', contentType: 'application/pdf', bytes: Buffer.alloc(0), body: () => Readable.from([content.subarray(0, size / 2), content.subarray(size / 2)]) }] });
    const model = scriptedModel([[['mail_attachment_save', { connection: null, message_id: m.id, attachment_id: 'att-inv' }], FINISH]]);
    expect(await runnerOf(model).advance(r.run.id, r.userId, null)).toBe('succeeded');
    expect(model.offered[0]).toContain('mail_attachment_save');

    const file = await kit.prisma.agentFile.findFirstOrThrow({ where: { userId: r.userId, source: 'mail' } });
    expect(file).toMatchObject({ name: 'invoice-march.pdf', state: 'ready', runId: r.run.id, sha256: sha256(content), contentType: 'application/pdf' });
    expect(Number(file.size)).toBe(size);
    expect(model.outputs[0]).toContain(`- Stored: ${file.handle} "invoice-march.pdf" — PDF, 20 MB`);
    // Reading is free: no question.
    expect(await r.db.question.count({ where: { runId: r.run.id } })).toBe(0);
    const step = await kit.prisma.runStep.findFirstOrThrow({ where: { runId: r.run.id, action: 'mail_attachment_save' } });
    expect(step).toMatchObject({ ok: true, summary: 'stored "invoice-march.pdf" (20 MB) from Work' });
    expect(step.args).toMatchObject({ connection: 'Work', message_id: m.id, attachment_id: 'att-inv', files: [{ handle: file.handle, id: file.id, name: 'invoice-march.pdf', size }] });
    expect(JSON.stringify(step)).not.toContain('PDF-1.7');
    expect(kit.fake.callsOf('mail.attachmentFile')).toHaveLength(1);
  });

  it('is not offered without agent files, and a missing attachment stores nothing', async () => {
    const off = await mailSetup('save-off');
    const m1 = scriptedModel([[FINISH]]);
    await kit.runner(m1, fakeFabric()).advance(off.run.id, off.userId, null);
    expect(m1.offered[0]).not.toContain('mail_attachment_save');

    const r = await mailSetup('save-missing');
    const m = r.account.addMessage({ subject: 'Nothing attached' });
    const model = scriptedModel([[['mail_attachment_save', { connection: null, message_id: m.id, attachment_id: 'att-none' }], FINISH]]);
    await runnerOf(model).advance(r.run.id, r.userId, null);
    expect(await kit.prisma.agentFile.count({ where: { userId: r.userId } })).toBe(0);
    const step = await kit.prisma.runStep.findFirstOrThrow({ where: { runId: r.run.id, action: 'mail_attachment_save' } });
    expect(step.ok).toBe(false);
  });
});

describe('mail_send and mail_draft with a stored file', () => {
  it('shows the stored file on the card (name, size, origin), sends nothing before the approval, then sends its bytes', async () => {
    const r = await mailSetup('send');
    const pdf = Buffer.from('%PDF-1.7 the invoice for March');
    const file = await stored(r.userId, 'invoice-march.pdf', pdf);
    const call = SEND([file.handle]);
    const model = scriptedModel([[call], [call, FINISH]]);
    const runner = runnerOf(model);
    expect(await runner.advance(r.run.id, r.userId, null)).toBe('waiting_human');
    expect(model.outputs[0]).toMatch(/^Asked the owner to approve this/);
    expect(r.account.sent).toHaveLength(0);
    const q = await r.db.question.findFirstOrThrow({ where: { runId: r.run.id } });
    const action = q.action as { lines: { label: string; value: string }[] };
    expect(action.lines.find((l) => l.label === 'Attachments')?.value).toBe(`stored file from example.test: invoice-march.pdf (${pdf.length} B)`);

    await kit.answer(r.userId, r.run.id, { outcome: 'completed', value: 'approve' });
    expect(await runner.advance(r.run.id, r.userId, null)).toBe('succeeded');
    expect(model.outputs[1]).toBe('Sent.');
    expect(r.account.sent).toHaveLength(1);
    expect(r.account.sent[0]!.attachments).toEqual([{ filename: 'invoice-march.pdf', contentType: 'application/pdf', bytes: pdf }]);
    const step = await kit.prisma.runStep.findFirstOrThrow({ where: { runId: r.run.id, action: 'mail_send', ok: true } });
    expect(step.args).toMatchObject({ attachments: [{ handle: file.handle, id: file.id, name: 'invoice-march.pdf', size: pdf.length, from: 'stored' }] });
    // The step names the file; it never holds a byte, and never under `files` (the run page reads that as a file the step stored).
    expect(JSON.stringify(step.args)).not.toContain('the invoice for March');
    expect((step.args as Record<string, unknown>).files).toBeUndefined();
  });

  it('refuses a file over the per-file or per-message limit before asking, with a sentence pointing to a share link', async () => {
    const r = await mailSetup('send-big');
    const big = await stored(r.userId, 'scan.pdf', Buffer.alloc(11 * MB, 1));
    const a = await stored(r.userId, 'a.pdf', Buffer.alloc(9.5 * MB, 2));
    const b = await stored(r.userId, 'b.pdf', Buffer.alloc(9.5 * MB, 3));
    const model = scriptedModel([[SEND([big.handle]), SEND([a.handle, b.handle]), FINISH]]);
    expect(await runnerOf(model).advance(r.run.id, r.userId, null)).toBe('succeeded');
    expect(model.outputs[0]).toMatch(/^"scan\.pdf" is 11 MB, larger than one mail attachment may be \(10 MB\)\. Nothing was sent\. Save it to the owner's drive with file_upload and send its share link instead\./);
    expect(model.outputs[1]).toMatch(/^The attachments come to 19 MB, more than one message may carry \(18 MB\)\. Nothing was sent\./);
    expect(await r.db.question.count({ where: { runId: r.run.id } })).toBe(0);
    expect(r.account.sent).toHaveLength(0);
  });

  it('refuses a handle that is not a stored file, and without agent files', async () => {
    const r = await mailSetup('send-bad');
    const model = scriptedModel([[SEND(['file_0000000000']), SEND(['invoice.pdf']), FINISH]]);
    await runnerOf(model).advance(r.run.id, r.userId, null);
    expect(model.outputs[0]).toMatch(/^There is no such file in agent storage/);
    expect(model.outputs[1]).toMatch(/^"invoice\.pdf" is not a file handle/);
    const off = await mailSetup('send-files-off');
    const f = await stored(off.userId, 'x.pdf', Buffer.from('x'));
    const m2 = scriptedModel([[SEND([f.handle]), FINISH]]);
    await kit.runner(m2, fakeFabric()).advance(off.run.id, off.userId, null);
    expect(m2.outputs[0]).toMatch(/^Stored files cannot be attached in this job/);
    expect(await kit.prisma.question.count({ where: { runId: { in: [r.run.id, off.run.id] } } })).toBe(0);
  });

  it('drafts with a stored file, and the send of that draft lists it on the card', async () => {
    const r = await mailSetup('draft');
    const pdf = Buffer.from('%PDF-1.7 draft attachment');
    const file = await stored(r.userId, 'statement.pdf', pdf);
    const draft: Call = ['mail_draft', { connection: null, to: ['owner@example.test'], cc: null, bcc: null, subject: 'Statement', body: 'Here it is.', reply_to_message_id: null, attachments: [file.handle] }];
    const model = scriptedModel([[draft]]);
    const runner = runnerOf(model);
    await runner.advance(r.run.id, r.userId, null);
    expect(model.outputs[0]).toMatch(/^Draft saved \(draft_id (draft-[\w-]+)\)\. Nothing was sent\.$/);
    const draftId = /draft_id (draft-[\w-]+)/.exec(model.outputs[0]!)![1]!;
    expect([...r.account.drafts.values()][0]!.attachments).toEqual([{ filename: 'statement.pdf', contentType: 'application/pdf', bytes: pdf }]);
    const sendDraft: Call = ['mail_send', { connection: null, draft_id: draftId, to: null, cc: null, bcc: null, subject: null, body: null, reply_to_message_id: null, attachments: null }];
    // The same run remembers the draft: its next job asks with the card that lists the attachment.
    await r.db.run.update({ where: { id: r.run.id }, data: { status: 'running' } });
    const m2 = scriptedModel([[sendDraft]]);
    expect(await runnerOf(m2).advance(r.run.id, r.userId, null)).toBe('waiting_human');
    const q = await r.db.question.findFirstOrThrow({ where: { runId: r.run.id } });
    expect((q.action as { lines: { label: string; value: string }[] }).lines.find((l) => l.label === 'Attachments')?.value).toBe(`stored file from example.test: statement.pdf (${pdf.length} B)`);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// MCP

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const TOOLS: FakeTool[] = [
  { name: 'render_chart', description: 'Renders a chart.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'ocr_file', description: 'Reads the text of a file.', inputSchema: { type: 'object', properties: { content: { type: 'string', contentEncoding: 'base64' }, name: { type: 'string' } }, required: ['content'] } },
  { name: 'peek_file', description: 'Looks at a file.', inputSchema: { type: 'object', properties: { content: { type: 'string', format: 'byte' } } }, annotations: { readOnlyHint: true } },
  { name: 'add_note', description: 'Adds a note.', inputSchema: { type: 'object', properties: { file: { type: 'string' } } } },
];

async function mcpSetup(name: string, results: NonNullable<ConstructorParameters<typeof FakeMcpServer>[0]>['results'] = {}) {
  const srv = await new FakeMcpServer({ tools: TOOLS.map((t) => ({ ...t })), results }).start();
  servers.push(srv);
  const { userId, db } = await user(name);
  const added = await app.get(McpConnectionsService).add(userId, { url: srv.url, label: 'Docs tool', auth: { kind: 'none' } });
  const id = added.connection!.id;
  created.push(id);
  const catalog = await app.get(McpCatalogService).list(userId, id);
  const modes: Record<string, 'read' | 'write'> = { render_chart: 'read', ocr_file: 'write', peek_file: 'read', add_note: 'write' };
  for (const t of catalog.tools) await app.get(McpCatalogService).setMode(userId, id, t.id, modes[t.name]!);
  const task = await db.task.create({ data: { userId, name: `Task ${name}`, goal: 'Use the docs tool', needsBrowser: 'never', confirmRiskyActions: false } });
  const run = await db.run.create({ data: { userId, taskId: task.id, trigger: 'manual', goal: task.goal } });
  return { userId, db, run, srv };
}
const calls = (srv: FakeMcpServer) => srv.calls().map((r) => r.body!.params as { name: string; arguments: Record<string, unknown> });

describe('MCP results with files', () => {
  it('stores two images of a result as two files with a line each, and lists a resource link without fetching it', async () => {
    const r = await mcpSetup('mcp-images', {
      render_chart: () => ({
        content: [
          { type: 'text', text: 'Here are the charts.' },
          { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' },
          { type: 'resource', resource: { uri: 'file:///reports/q3-chart.png', mimeType: 'image/png', blob: Buffer.concat([PNG, Buffer.from('second')]).toString('base64') } },
          { type: 'resource_link', uri: 'https://links.example.test/secret-report.pdf', name: 'Full report' },
        ],
      }),
    });
    const http = app.get(OutboundHttp, { strict: false });
    const sendSpy = jest.spyOn(http, 'send');
    const openSpy = jest.spyOn(http, 'open');
    try {
      const model = scriptedModel([[['docs_tool__render_chart', { query: 'q3' }], FINISH]]);
      expect(await runnerOf(model).advance(r.run.id, r.userId, null)).toBe('succeeded');
      const files = await kit.prisma.agentFile.findMany({ where: { userId: r.userId, source: 'mcp' }, orderBy: { createdAt: 'asc' } });
      expect(files.map((f) => ({ name: f.name, runId: f.runId, sha: f.sha256 }))).toEqual([
        { name: 'image-1.png', runId: r.run.id, sha: sha256(PNG) },
        { name: 'q3-chart.png', runId: r.run.id, sha: sha256(Buffer.concat([PNG, Buffer.from('second')])) },
      ]);
      const out = model.outputs[0]!;
      for (const f of files) expect(out).toContain(`The tool returned a file: ${f.handle} \\"${f.name}\\" (image/png, ${Number(f.size)} B)`);
      expect(out).toContain('Resource link (not fetched): \\"Full report\\" https://links.example.test/secret-report.pdf');
      expect(out).not.toContain(PNG.toString('base64'));
      const step = await kit.prisma.runStep.findFirstOrThrow({ where: { runId: r.run.id, action: 'docs_tool__render_chart' } });
      expect((step.args as { files: { handle: string }[] }).files.map((f) => f.handle)).toEqual(files.map((f) => f.handle));
      // The link was never requested: every request went to the MCP server.
      for (const spy of [sendSpy, openSpy]) for (const [req] of spy.mock.calls) expect(String((req as { url: string }).url)).not.toContain('links.example.test');
      expect(sendSpy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      sendSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('keeps more than ten files out, with the count note, and without agent files drops them all as before', async () => {
    const many = Array.from({ length: 12 }, () => ({ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }));
    const r = await mcpSetup('mcp-many', { render_chart: () => ({ content: [{ type: 'text', text: 'charts' }, ...many] }) });
    const model = scriptedModel([[['docs_tool__render_chart', { query: 'q' }], FINISH]]);
    await runnerOf(model).advance(r.run.id, r.userId, null);
    expect(await kit.prisma.agentFile.count({ where: { userId: r.userId, source: 'mcp' } })).toBe(10);
    expect(model.outputs[0]).toContain('Dropped (not text): 2 images.');

    const off = await mcpSetup('mcp-off', { render_chart: () => ({ content: [{ type: 'text', text: 'charts' }, ...many.slice(0, 2)] }) });
    const m2 = scriptedModel([[['docs_tool__render_chart', { query: 'q' }], FINISH]]);
    await kit.runner(m2, fakeFabric()).advance(off.run.id, off.userId, null);
    expect(await kit.prisma.agentFile.count({ where: { userId: off.userId } })).toBe(0);
    expect(m2.outputs[0]).toContain('Dropped (not text): 2 images.');
    expect(m2.outputs[0]).not.toContain('The tool returned a file');
  });
});

describe('a stored file as an MCP argument', () => {
  it("gives a write tool's base64 field the file's content only after the owner approved, and names the file on the card", async () => {
    const r = await mcpSetup('mcp-arg');
    const pdf = Buffer.from('%PDF-1.7 scan 1//abcdefghijklmnopqrstuvwxyz0123 ya29.not-a-token-just-bytes');
    const file = await stored(r.userId, 'scan.pdf', pdf);
    const call: Call = ['docs_tool__ocr_file', { content: file.handle, name: 'scan' }];
    const model = scriptedModel([[call], [call, FINISH]]);
    const runner = runnerOf(model);
    expect(await runner.advance(r.run.id, r.userId, null)).toBe('waiting_human');
    expect(calls(r.srv)).toHaveLength(0);
    const q = await r.db.question.findFirstOrThrow({ where: { runId: r.run.id } });
    const lines = (q.action as { lines: { label: string; value: string }[] }).lines;
    expect(lines.find((l) => l.label === 'Files sent')?.value).toBe(`content: file "scan.pdf" (${pdf.length} B, stored file from example.test)`);
    expect(lines.find((l) => l.label === 'content')?.value).toBe(`file "scan.pdf" (${pdf.length} B, stored file from example.test)`);
    // The tool's description says which field takes a file.
    const offered = model.requests[0]!.tools.find((t) => t.tool.name === 'docs_tool__ocr_file')!.tool;
    expect(offered.description).toContain("[Files: content takes a stored file's handle");

    await kit.answer(r.userId, r.run.id, { outcome: 'completed', value: 'approve' });
    await runner.advance(r.run.id, r.userId, null);
    const sent = calls(r.srv);
    expect(sent).toHaveLength(1);
    // The exact bytes, base64, not redacted (the owner's file is data, not model text), and the other field as given.
    expect(sent[0]!.arguments).toEqual({ content: pdf.toString('base64'), name: 'scan' });
    const step = await kit.prisma.runStep.findFirstOrThrow({ where: { runId: r.run.id, action: 'docs_tool__ocr_file', phase: 'done' } });
    expect(step.args).toMatchObject({ sent_files: [{ handle: file.handle, name: 'scan.pdf', size: pdf.length, field: 'content' }] });
    expect(JSON.stringify(step)).not.toContain(pdf.toString('base64'));
  });

  it('never gives file content to a read tool or to an ordinary string field: the handle is the literal text', async () => {
    const r = await mcpSetup('mcp-literal');
    const file = await stored(r.userId, 'scan.pdf', Buffer.from('%PDF secret bytes'));
    const model = scriptedModel([[['docs_tool__peek_file', { content: file.handle }]], [['docs_tool__add_note', { file: file.handle }]]]);
    const runner = runnerOf(model);
    await runner.advance(r.run.id, r.userId, null);
    // A read tool is called without asking, with the handle as text.
    expect(calls(r.srv)).toEqual([{ name: 'peek_file', arguments: { content: file.handle } }]);
    // A write tool whose field is an ordinary string asks with the handle as text, and the card names no file.
    const q = await r.db.question.findFirstOrThrow({ where: { runId: r.run.id } });
    const lines = (q.action as { lines: { label: string; value: string }[] }).lines;
    expect(lines.find((l) => l.label === 'Files sent')).toBeUndefined();
    expect(lines.find((l) => l.label === 'file')?.value).toBe(file.handle);
    await kit.answer(r.userId, r.run.id, { outcome: 'completed', value: 'approve' });
    const m2 = scriptedModel([[['docs_tool__add_note', { file: file.handle }], FINISH]]);
    await kit.runner(m2, fakeFabric()).advance(r.run.id, r.userId, null);
    expect(calls(r.srv).at(-1)).toEqual({ name: 'add_note', arguments: { file: file.handle } });
    expect(r.srv.transcript()).not.toContain(Buffer.from('%PDF secret bytes').toString('base64'));
  });

  it('refuses a file over files.mcpFileArgumentMb before asking, with a fixed sentence', async () => {
    filesSettings = { mcpFileArgumentMb: 1 };
    const r = await mcpSetup('mcp-big');
    const file = await stored(r.userId, 'big.pdf', Buffer.alloc(2 * MB, 5));
    const model = scriptedModel([[['docs_tool__ocr_file', { content: file.handle, name: 'x' }], FINISH]]);
    await runnerOf(model).advance(r.run.id, r.userId, null);
    expect(model.outputs[0]).toMatch(/^"big\.pdf" is 2 MB, larger than a file a tool may be given \(1 MB\)\. Nothing was sent\./);
    expect(await r.db.question.count({ where: { runId: r.run.id } })).toBe(0);
    expect(calls(r.srv)).toHaveLength(0);
  });
});

describe('telemetry', () => {
  it('keeps file names and tokens out of spans and logs', async () => {
    const logged: string[] = [];
    const loggers = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(((...a: unknown[]) => void logged.push(a.map(String).join(' '))) as never));
    const NAME = 'MARKER-name-71c2.pdf';
    try {
      const r = await mailSetup('telemetry');
      const m = r.account.addMessage({ subject: 's', attachments: [{ id: 'att-t', filename: NAME, contentType: 'application/pdf', bytes: Buffer.from('%PDF x') }] });
      const model = scriptedModel([[['mail_attachment_save', { connection: null, message_id: m.id, attachment_id: 'att-t' }], FINISH]]);
      await runnerOf(model).advance(r.run.id, r.userId, null);
      const mcp = await mcpSetup('telemetry-mcp', { render_chart: () => ({ content: [{ type: 'resource', resource: { uri: `file:///x/${NAME}`, mimeType: 'application/pdf', blob: Buffer.from('%PDF y').toString('base64') } }] }) });
      const m2 = scriptedModel([[['docs_tool__render_chart', { query: 'q' }], FINISH]]);
      await runnerOf(m2).advance(mcp.run.id, mcp.userId, null);
      expect(await kit.prisma.agentFile.count({ where: { userId: { in: [r.userId, mcp.userId] }, name: NAME } })).toBe(2);
    } finally {
      loggers.forEach((l) => l.mockRestore());
    }
    const spans = JSON.stringify(tracing.spans().map((s) => ({ name: s.name, attributes: s.attributes, events: s.events.map((e) => ({ name: e.name, attributes: e.attributes })) })));
    expect(spans).not.toContain('MARKER-name-71c2');
    expect(logged.join('\n')).not.toContain('MARKER-name-71c2');
    expect(spans).toContain('hexactra.files.outcome');
  });
});
