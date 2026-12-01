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

  it('saves without asking (E58.6), exactly once; the step keeps no bytes', async () => {
    const r = await setup('card');
    r.account.addFile({ id: 'fold-receipts', name: 'Receipts', kind: 'folder', mimeType: 'application/vnd.google-apps.folder' });
    const f = await r.store('MARKER-statement-march.pdf');
    tracing.reset();
    const model = scriptedModel([[UP(f.handle, 'fold-receipts'), FINISH]]);
    expect(await r.runner(model).advance(r.run.id, r.userId, null)).toBe('succeeded');
    expect(model.requests[0]!.tools.find((t) => t.tool.name === 'file_upload')!.tool.description).toContain('source file');
    expect(await kit.prisma.question.count({ where: { runId: r.run.id } })).toBe(0);
    const puts = putsOf(r.conn.id);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.args).toEqual([{ name: 'MARKER-statement-march.pdf', contentType: 'application/pdf', size: CONTENT.length, folderId: 'fold-receipts' }]);
    const created = r.account.files.find((x) => x.name === 'MARKER-statement-march.pdf')!;
    expect(created.parentId).toBe('fold-receipts');
    expect(r.account.uploads.get(created.id)!.toString()).toBe(CONTENT);
    expect(model.outputs[0]).toBe(`Saved (file_id ${created.id}).`);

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

  it('E58.23: the same name and the same content already in the folder answers that file (existed), never a second copy; other content is uploaded and said', async () => {
    const r = await setup('idem');
    r.account.addFile({ id: 'fold-idem', name: 'Marriott', kind: 'folder', mimeType: 'application/vnd.google-apps.folder' });
    const f = await r.store('HotelBill_93143.pdf');
    const NAME = 'Marriott-2026-11-22-Residence-Inn-Pigeon-Forge.pdf';
    // The owner's run 594e8ec7: the same handle uploaded under the same name twice in one run.
    const model = scriptedModel([[UP(f.handle, 'fold-idem', NAME), UP(f.handle, 'fold-idem', NAME), FINISH]]);
    expect(await r.runner(model).advance(r.run.id, r.userId, null)).toBe('succeeded');
    expect(putsOf(r.conn.id)).toHaveLength(1);
    expect(r.account.files.filter((x) => x.name === NAME)).toHaveLength(1);
    const first = r.account.files.find((x) => x.name === NAME)!;
    expect(JSON.parse(model.outputs[1]!)).toMatchObject({ id: first.id, existed: true });
    const steps = (await stepsOf(r.run.id)).filter((x) => x.action === 'file_upload' && x.ok);
    expect(steps.map((x) => x.summary)[1]).toMatch(/already in the folder in Work, with the same content: not saved again$/);

    // A later run, a file the provider reports a hash for (another run uploaded it): found by size and SHA-256.
    const run2 = await r.newRun();
    const m2 = scriptedModel([[UP(f.handle, 'fold-idem', NAME), FINISH]]);
    expect(await r.runner(m2).advance(run2.id, r.userId, null)).toBe('succeeded');
    expect(putsOf(r.conn.id)).toHaveLength(1);

    // The same name with other content: uploaded, and the model is told a second file of that name now exists.
    const other = await r.store('HotelBill_other.pdf', 'https://statements.bankco.com/march', '%PDF-1.7 OTHER-BYTES');
    const run3 = await r.newRun();
    const m3 = scriptedModel([[UP(other.handle, 'fold-idem', NAME), FINISH]]);
    expect(await r.runner(m3).advance(run3.id, r.userId, null)).toBe('succeeded');
    expect(putsOf(r.conn.id)).toHaveLength(2);
    expect(m3.outputs[0]).toMatch(/^Saved \(file_id .*\)\. A file of the same name with different content was already in the folder/);
  });

  it('E58.23: file_trash moves this run\'s own upload to the trash; a file the run did not create is refused', async () => {
    const r = await setup('trash');
    r.account.addFile({ id: 'fold-t', name: 'Bills', kind: 'folder', mimeType: 'application/vnd.google-apps.folder' });
    r.account.addFile({ id: 'owners-file', name: 'Owner.pdf', kind: 'pdf', mimeType: 'application/pdf', parentId: 'fold-t' });
    const f = await r.store('mistake.pdf');
    const TRASH = (file_id: string): Call => ['file_trash', { connection: null, file_id }];
    // Its own upload, by the id file_upload answered (read when the call is made).
    const own: Call = ['file_trash', { connection: null, get file_id() { return /file_id (\S+)\)/.exec(model.outputs[0]!)![1]!; } }];
    const model = scriptedModel([[UP(f.handle, 'fold-t'), TRASH('owners-file'), own, FINISH]]);
    expect(await r.runner(model).advance(r.run.id, r.userId, null)).toBe('succeeded');
    expect(model.outputs[1]).toMatch(/^Not moved to the trash: file_trash only removes a file this run created/);
    expect(model.outputs[2]).toBe('Moved to the trash (the owner can restore it).');
    expect(r.account.files.map((x) => x.id)).toContain('owners-file');
    expect(r.account.files.some((x) => x.name === 'mistake.pdf')).toBe(false);
    expect(kit.fake.callsOf('documents.trashFile').filter((c) => c.connectionId === r.conn.id)).toHaveLength(1);
    expect(await kit.prisma.question.count({ where: { runId: r.run.id } })).toBe(0);
  });

  it('a bad handle and an expired file are refused before anything is sent, and nothing is asked', async () => {
    const r = await setup('decline');
    const model = scriptedModel([[UP('file_0000000000'), UP('not-a-handle'), FINISH]]);
    await r.runner(model).advance(r.run.id, r.userId, null);
    expect(model.outputs[0]).toMatch(/^There is no such file in agent storage/);
    expect(model.outputs[1]).toMatch(/^That is not a file handle/);
    expect(putsOf(r.conn.id)).toHaveLength(0);
    expect(await kit.prisma.question.count({ where: { runId: r.run.id } })).toBe(0);
  });

  it('an attempt whose outcome is unknown is recorded and never repeated on its own: the retry asks the owner on a card built from the facts', async () => {
    const r = await setup('rule');
    r.account.addFile({ id: 'fold-receipts', name: 'Receipts', kind: 'folder', mimeType: 'application/vnd.google-apps.folder' });
    const three = await r.store('three.pdf');
    kit.fake.failNext('files.putFile', new CapabilityError('PROVIDER_ERROR', { status: 0, outcomeUnknown: true }));
    const before = putsOf(r.conn.id).length;
    const m3 = scriptedModel([[UP(three.handle, 'fold-receipts'), UP(three.handle, 'fold-receipts')]]);
    expect(await r.runner(m3).advance(r.run.id, r.userId, null)).toBe('waiting_human');
    expect(m3.outputs[0]).toMatch(/may or may not have happened\. Do not repeat it blindly: look for it with docs_search first/);
    expect(m3.outputs[1]).toMatch(/^Asked the owner to approve this/);
    expect(putsOf(r.conn.id).length - before).toBe(1);
    const step = (await stepsOf(r.run.id)).find((s) => s.action === 'file_upload')!;
    expect(step.ok).toBe(false);
    expect(step.summary).toMatch(/The outcome is not known\.$/);
    const q = (await pending(r.run.id))!;
    expect(q.prompt.split('\n')).toEqual(
      expect.arrayContaining([
        'The agent asks to save a file to "Work".',
        `File: three.pdf (${CONTENT.length} B)`,
        'Type: PDF',
        'From: downloaded from bankco.com',
        'Folder: Receipts (fold-receipts)',
      ]),
    );
    expect(q.rememberable).toBeNull();
  });

  it('a failure before the last part created nothing: the same call can be retried without asking', async () => {
    const r = await setup('retry');
    const f = await r.store('retry.pdf');
    kit.fake.failNext('files.putFile', new CapabilityError('PROVIDER_ERROR', { status: 0, reason: 'INTERRUPTED' }));
    const model = scriptedModel([[UP(f.handle), UP(f.handle), FINISH]]);
    expect(await r.runner(model).advance(r.run.id, r.userId, null)).toBe('succeeded');
    expect(model.outputs[0]).not.toMatch(/may or may not/);
    expect(model.outputs[1]).toMatch(/^Saved \(file_id /);
    expect(r.account.files.filter((x) => x.name === 'retry.pdf')).toHaveLength(1);
    expect(await kit.prisma.question.count({ where: { runId: r.run.id } })).toBe(0);
  });

  it('Stop during the upload cancels it, records the step and stops the run', async () => {
    const r = await setup('stop');
    const f = await r.store('stopped.pdf');
    const model = scriptedModel([[UP(f.handle), FINISH]]);
    const runner = r.runner(model);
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
