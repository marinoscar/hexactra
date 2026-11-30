// `file_upload` with a stored file in a real run (E57.20, #1154): the real goal runner, the real capability hub, gate, questions, saved
// approvals and agent file store, a real database, the capability double behind the hub (its `putFile` reads the stream part by part,
// as an upload session does) and in-memory object storage. The resumable protocols of Google and Microsoft are proven by the
// conformance kit against their fakes (connections-file-google.spec.ts, microsoft/connections-file-microsoft.spec.ts). What the
// issue's acceptance asks of the tool:
//   - the card shows the file's masked name, size, type, origin, the account and the folder; declining refuses; approving sends once;
//   - a saved approval of the tool on the account lets it through without a card; an attempt whose outcome is unknown is never
//     covered by it;
//   - Stop during the upload cancels it and records the step;
//   - with docs_write off the tool is not offered; without agent files a stored file is refused before anyone is asked;
//   - a step keeps the handle, the masked name and the size; no file name is in a span.
import { Readable } from 'node:stream';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { AgentFilesService } from '../src/agent-files/agent-files.service';
import { CapabilityError } from '../src/connections/capabilities';
import { RunStopSignal } from '../src/runner/stop-signal';
import { installMemoryTracing, spanText } from './helpers/otel-memory';
import { connectionKit, fakeFabric, login, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { memoryObjects } from './support/fake-file-downloads';

let app: NestFastifyApplication;
let kit: Kit;
let files: AgentFilesService;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const storage = memoryObjects();
type Internals = { objects?: unknown; systemSettings?: unknown };
let saved: Internals;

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
  files = app.get(AgentFilesService, { strict: false });
  const internals = files as unknown as Internals;
  saved = { objects: internals.objects, systemSettings: internals.systemSettings };
  internals.objects = storage;
  internals.systemSettings = { getNamespace: async () => ({}) };
}, 120_000);
afterAll(async () => {
  Object.assign(files as unknown as Internals, saved);
  await kit?.cleanup();
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await app?.close();
});
afterEach(() => {
  kit.fake.onPut = undefined;
});

const ALL = ['mail_read', 'mail_send', 'mail_modify', 'calendar_read', 'calendar_write', 'docs_read', 'docs_write'];
const READ = ['mail_read', 'calendar_read', 'docs_read'];
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];
const UP = (file: string, folder_id: string | null = null, name: string | null = null): Call => ['file_upload', { connection: null, source: 'file', file, step: null, run: null, name, folder_id }];
const CONTENT = '%PDF-1.7 THE-STATEMENT-BYTES-0042';

async function setup(name: string, capabilities: string[] = ALL) {
  const userId = await login(app, `rcu-${name}-${stamp}@example.test`);
  const db = kit.prisma.forUser({ userId });
  const conn = await kit.connect(userId, 'Work', capabilities, { email: `work-${name}@example.test` });
  const task = await db.task.create({ data: { userId, name: `Task ${name}`, goal: 'Save the statement to my Drive', needsBrowser: 'never', confirmRiskyActions: false } });
  const run = await db.run.create({ data: { userId, taskId: task.id, trigger: 'manual', goal: task.goal } });
  const account = kit.fake.account(conn.id);
  const runner = (model: ReturnType<typeof scriptedModel>, opts: { files?: boolean } = {}) => {
    const r = kit.runner(model, fakeFabric());
    if (opts.files !== false) r.agentFiles = files;
    return r;
  };
  const store = (fileName: string, origin: string | null = 'https://statements.bankco.com/march', content = CONTENT) =>
    files.put({ userId }, { source: origin ? 'download' : 'owner', name: fileName, origin }, Readable.from([Buffer.from(content)]));
  const newRun = () => db.run.create({ data: { userId, taskId: task.id, trigger: 'manual', goal: task.goal } });
  return { userId, db, task, run, conn, account, runner, store, newRun };
}

const putsOf = (connectionId: string) => kit.fake.callsOf('files.putFile').filter((c) => c.connectionId === connectionId);
const stepsOf = (runId: string) => kit.prisma.runStep.findMany({ where: { runId }, orderBy: { seq: 'asc' } });
const pending = (runId: string) => kit.prisma.question.findFirst({ where: { runId, status: 'pending' } });

describe('file_upload with a stored file', () => {
  const tracing = installMemoryTracing();
  afterAll(() => tracing.uninstall());

  it('asks with the name, size, type, origin, account and folder; approving sends exactly once; the step keeps no bytes', async () => {
    const r = await setup('card');
    r.account.addFile({ id: 'fold-receipts', name: 'Receipts', kind: 'folder', mimeType: 'application/vnd.google-apps.folder' });
    const f = await r.store('MARKER-statement-march.pdf');
    tracing.reset();
    const model = scriptedModel([[UP(f.handle, 'fold-receipts')], [UP(f.handle, 'fold-receipts'), FINISH]]);
    const runner = r.runner(model);
    expect(await runner.advance(r.run.id, r.userId, null)).toBe('waiting_human');
    expect(model.requests[0]!.tools.find((t) => t.tool.name === 'file_upload')!.tool.description).toContain('source file');
    expect(model.outputs[0]).toMatch(/^Asked the owner to approve this/);
    // Nothing left before the owner answered.
    expect(putsOf(r.conn.id)).toHaveLength(0);

    const q = (await pending(r.run.id))!;
    expect(q.prompt.split('\n')).toEqual(
      expect.arrayContaining([
        'The agent asks to save a file to "Work".',
        `File: MARKER-statement-march.pdf (${CONTENT.length} B)`,
        'Type: PDF',
        'From: downloaded from bankco.com',
        `Account: Work (work-card@example.test)`,
        'Folder: Receipts (fold-receipts)',
      ]),
    );
    expect(q.rememberable).toMatchObject({ kind: 'connection', host: r.conn.id, matchKey: 'file_upload' });

    await kit.answer(r.userId, r.run.id, { outcome: 'completed', value: 'approve' });
    expect(await runner.advance(r.run.id, r.userId, null)).toBe('succeeded');
    const puts = putsOf(r.conn.id);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.args).toEqual([{ name: 'MARKER-statement-march.pdf', contentType: 'application/pdf', size: CONTENT.length, folderId: 'fold-receipts' }]);
    const created = r.account.files.find((x) => x.name === 'MARKER-statement-march.pdf')!;
    expect(created.parentId).toBe('fold-receipts');
    expect(r.account.uploads.get(created.id)!.toString()).toBe(CONTENT);
    expect(model.outputs[1]).toBe(`Saved (file_id ${created.id}).`);

    const step = (await stepsOf(r.run.id)).find((s) => s.action === 'file_upload' && s.ok)!;
    expect(step.args).toMatchObject({ connection: 'Work', source: 'file', uploaded: [{ handle: f.handle, id: f.id, name: 'MARKER-statement-march.pdf', size: CONTENT.length }], size: CONTENT.length, folder_id: 'fold-receipts' });
    expect(step.summary).toBe(`saved the file "MARKER-statement-march.pdf" (${CONTENT.length} B) to Work`);
    expect(JSON.stringify(step)).not.toContain('THE-STATEMENT-BYTES');
    // The span keeps an outcome, a count and a size bucket: no name, no bytes.
    const spans = tracing.spans().map(spanText).join('\n');
    expect(spans).toContain('hexactra.files.outcome');
    expect(spans).not.toContain('MARKER-statement');
    expect(spans).not.toContain('THE-STATEMENT-BYTES');
  });

  it('declining refuses the call and nothing is sent; a bad handle and an expired file are refused before anyone is asked', async () => {
    const r = await setup('decline');
    const f = await r.store('statement.pdf', null);
    const model = scriptedModel([[UP(f.handle)], [UP(f.handle), UP('file_0000000000'), UP('not-a-handle'), FINISH]]);
    const runner = r.runner(model);
    await runner.advance(r.run.id, r.userId, null);
    const q = (await pending(r.run.id))!;
    expect(q.prompt).toContain('From: added by you');
    await kit.answer(r.userId, r.run.id, { outcome: 'completed', value: 'deny' });
    await runner.advance(r.run.id, r.userId, null);
    expect(model.outputs[1]).toMatch(/^The owner declined this exact call/);
    expect(model.outputs[2]).toMatch(/^There is no such file in agent storage/);
    expect(model.outputs[3]).toMatch(/^That is not a file handle/);
    expect(putsOf(r.conn.id)).toHaveLength(0);
    expect(await kit.prisma.question.count({ where: { runId: r.run.id } })).toBe(1);
  });

  it('a saved approval lets the next upload through without a card; an attempt whose outcome is unknown is never covered by it', async () => {
    const r = await setup('rule');
    const first = await r.store('one.pdf');
    const m1 = scriptedModel([[UP(first.handle)]]);
    await r.runner(m1).advance(r.run.id, r.userId, null);
    await kit.answer(r.userId, r.run.id, { outcome: 'completed', value: 'approve', rememberRule: { enabled: true, scope: 'everywhere' } });
    const rule = await kit.prisma.approvalRule.findFirstOrThrow({ where: { userId: r.userId, kind: 'connection' } });
    expect(rule).toMatchObject({ host: r.conn.id, matchKey: 'file_upload', enabled: true });

    // Another run: the saved approval covers it, no card.
    const two = await r.store('two.pdf');
    const run2 = await r.newRun();
    const m2 = scriptedModel([[UP(two.handle), FINISH]]);
    expect(await r.runner(m2).advance(run2.id, r.userId, null)).toBe('succeeded');
    expect(m2.outputs[0]).toMatch(/^Saved \(file_id /);
    expect(await kit.prisma.question.count({ where: { runId: run2.id } })).toBe(0);
    expect(await kit.prisma.approvalRuleUse.count({ where: { ruleId: rule.id, runId: run2.id } })).toBe(1);

    // A third run: the last part's answer is lost. The outcome is unknown: recorded, not repeated, and the rule no longer covers it.
    const three = await r.store('three.pdf');
    const run3 = await r.newRun();
    kit.fake.failNext('files.putFile', new CapabilityError('PROVIDER_ERROR', { status: 0, outcomeUnknown: true }));
    const before = putsOf(r.conn.id).length;
    const m3 = scriptedModel([[UP(three.handle), UP(three.handle)]]);
    expect(await r.runner(m3).advance(run3.id, r.userId, null)).toBe('waiting_human');
    expect(m3.outputs[0]).toMatch(/may or may not have happened\. Do not repeat it blindly: look for it with docs_search first/);
    expect(m3.outputs[1]).toMatch(/^Asked the owner to approve this/);
    expect(putsOf(r.conn.id).length - before).toBe(1);
    const step = (await stepsOf(run3.id)).find((s) => s.action === 'file_upload')!;
    expect(step.ok).toBe(false);
    expect(step.summary).toMatch(/The outcome is not known\.$/);
  });

  it('a failure before the last part created nothing: the approval stands and the same call can be retried once', async () => {
    const r = await setup('retry');
    const f = await r.store('retry.pdf');
    kit.fake.failNext('files.putFile', new CapabilityError('PROVIDER_ERROR', { status: 0, reason: 'INTERRUPTED' }));
    const model = scriptedModel([[UP(f.handle)], [UP(f.handle), UP(f.handle), FINISH]]);
    const runner = r.runner(model);
    await runner.advance(r.run.id, r.userId, null);
    await kit.answer(r.userId, r.run.id, { outcome: 'completed', value: 'approve' });
    expect(await runner.advance(r.run.id, r.userId, null)).toBe('succeeded');
    expect(model.outputs[1]).not.toMatch(/may or may not/);
    expect(model.outputs[2]).toMatch(/^Saved \(file_id /);
    expect(r.account.files.filter((x) => x.name === 'retry.pdf')).toHaveLength(1);
    expect(await kit.prisma.question.count({ where: { runId: r.run.id } })).toBe(1);
  });

  it('Stop during the upload cancels it, records the step and stops the run', async () => {
    const r = await setup('stop');
    const f = await r.store('stopped.pdf');
    const model = scriptedModel([[UP(f.handle)], [UP(f.handle), FINISH]]);
    const runner = r.runner(model);
    await runner.advance(r.run.id, r.userId, null);
    await kit.answer(r.userId, r.run.id, { outcome: 'completed', value: 'approve' });
    kit.fake.onPut = async (bytes) => {
      if (bytes <= 0) return;
      await kit.prisma.run.update({ where: { id: r.run.id }, data: { cancelRequested: true } });
      stopSignals.at(-1)!.request();
    };
    const outcome = await runner.advance(r.run.id, r.userId, null);
    const final = outcome === 'cancelled' ? outcome : await r.runner(scriptedModel([])).advance(r.run.id, r.userId, null);
    expect(final).toBe('cancelled');
    expect(r.account.files.some((x) => x.name === 'stopped.pdf')).toBe(false);
    const step = (await stepsOf(r.run.id)).find((s) => s.action === 'file_upload')!;
    expect({ ok: step.ok, summary: step.summary }).toEqual({ ok: false, summary: 'Stopped by the owner while this was running; it was cancelled and nothing was saved.' });
  });

  it('with docs_write off the tool is not offered; without agent files a stored file is refused before anyone is asked', async () => {
    const readOnly = await setup('readonly', READ);
    const m1 = scriptedModel([[FINISH]]);
    await readOnly.runner(m1).advance(readOnly.run.id, readOnly.userId, null);
    expect(m1.offered[0]).not.toContain('file_upload');

    const off = await setup('nofiles');
    const m2 = scriptedModel([[UP('file_0123456789'), FINISH]]);
    expect(await off.runner(m2, { files: false }).advance(off.run.id, off.userId, null)).toBe('succeeded');
    expect(m2.offered[0]).toContain('file_upload');
    expect(m2.outputs[0]).toBe('A stored file cannot be saved to an account in this job: agent files are not available. Tell the owner.');
    expect(await kit.prisma.question.count({ where: { runId: off.run.id } })).toBe(0);
  });
});
