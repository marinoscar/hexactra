// `file_upload` with a stored file (E57.20, #1154): a file in agent storage (a download, a file the owner added, a file from an
// account or a mail) saved to a connected account's drive, through the connection file port (`putFile`: a resumable upload session,
// up to 500 MB). The tool's name and its two other sources (a run screenshot, the PDF report) are unchanged (docs.ts); this file holds
// the gate and the call of the third source, so docs.ts stays a list of tools.
//
// The rules (decision record console/docs/decisions/agent-files.md §14, epic #1133 decision 5):
//   * It ASKS, as every upload through a connected account does: the card is built here, on the server, from the store's own record
//     of the file (its masked name, size, type and where it came from), the account and the folder. A saved approval of this tool on
//     this account lets it through, matched by the server as today; nothing here creates or widens one.
//   * It is a commit: the intent is recorded before the first byte is sent (`commitCall`). A failure before the last part created
//     nothing (the session is cancelled) and the approval stands for a retry; a last part with no definite answer is UNKNOWN: never
//     repeated blindly, and no saved approval covers this tool on this account again in the run.
//   * Stop is checked between parts and during one: the session is cancelled, the step recorded and the run stops.
//   * The bytes never pass through the model, a step, a log, a span or a metric: a step keeps the file's handle, masked name and size;
//     the span keeps an outcome, a count and a size bucket.
import { fileTransferSupported } from '../../../../connections/capability-matrix';
import { CapabilityError, type FileInfo } from '../../../../connections/capabilities';
import type { QuestionAction } from '../../../../questions/questions.contract';
import { clip } from '@marinoscar/hexactra-agent';
import { FILE_SENTENCES, FILE_SPAN_ATTRS, fileErrorCode, fileErrorText, fileRef, formatBytes, maskedName, sizeBucket, stepFile, typeLabel, type FileView } from '@marinoscar/hexactra-files-agent';
import { sanitiseFileName } from '../../../../agent-files/file-name';
import type { HostContext } from '../../context';
import { commitCall } from './commit';
import { noteCreated } from './created-files';
import { callConnection, hashArgs, recordStep, refusal, type ConnectionDecision, type ConnectionGateRequest, type Picked } from './support';

/** The longest one upload is given, and the least (a small file always fits whatever is left of the job). */
export const FILE_PUT_MAX_MS = 30 * 60_000;
const FILE_PUT_MIN_MS = 60_000;

export interface StoredUploadArgs {
  file?: string | null;
  name: string | null;
  folder_id: string | null;
}

/** Where a stored file came from, as the owner reads it on the card. */
export function originText(file: Pick<FileView, 'source' | 'originDomain'>): string {
  if (file.source === 'owner') return 'added by you';
  if (file.originDomain) return `downloaded from ${file.originDomain}`;
  switch (file.source) {
    case 'account':
      return 'one of your connected accounts';
    case 'mail':
      return 'a mail attachment';
    case 'mcp':
      return 'a tool you added';
    case 'generated':
      return 'made by the agent';
    default:
      return 'a website';
  }
}

/** The stored file the call names, as the store records it now. */
async function storedFile(ctx: HostContext, raw: string | null | undefined): Promise<{ ok: true; file: FileView } | { ok: false; text: string }> {
  const ref = raw ? fileRef(raw) : null;
  if (!ref) return { ok: false, text: FILE_SENTENCES.badHandle };
  const files = ctx.ext.files;
  if (!files) return { ok: false, text: fileErrorText('FILES_OFF') };
  try {
    return { ok: true, file: await files.store.info(ref) };
  } catch (e) {
    return { ok: false, text: fileErrorText(fileErrorCode(e)) };
  }
}

/** Whether the run can send a stored file to this account: files on, a host that opens them, a provider that takes them. */
function refusedFor(ctx: HostContext, provider: string): string | null {
  if (!ctx.ext.files?.connectionFiles?.open || typeof ctx.ext.d.connections?.files !== 'function') return 'A stored file cannot be saved to an account in this job: agent files are not available. Tell the owner.';
  if (!fileTransferSupported(provider, 'putFile')) return 'This account cannot take a stored file.';
  return null;
}

const savedName = (a: StoredUploadArgs, file: FileView): string => sanitiseFileName((a.name ?? '').trim() || file.name);

/** The folder as the owner reads it: its name when the account answers, else its id; none is the drive's top level. */
async function folderText(ctx: HostContext, live: Picked['live'], folderId: string | null): Promise<string> {
  if (!folderId) return 'the top of the drive';
  const got = await callConnection(ctx, live, 'documents', (d) => d.getFile(folderId));
  return got.ok ? `${clip(got.value.name, 200)} (${clip(folderId, 100)})` : clip(folderId, 200);
}

/** The stored file's SHA-256, read from the store on the host (the tools' view of a file carries no hash); null when it cannot be read. */
async function storedSha256(ctx: HostContext, id: string): Promise<string | null> {
  try {
    return (await ctx.ext.d.agentFiles?.get({ userId: ctx.run.userId }, id))?.sha256?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/**
 * E58.23: a file of exactly `name` in the folder, and whether it holds the same content: the same size and the same SHA-256 (the provider's
 * own hash, or, when it reports none, the hash of this run's upload of that file). One search; a failed search uploads as before.
 */
async function sameFileIn(ctx: HostContext, conn: { id: string; label: string; provider: string }, folderId: string, name: string, file: FileView, sha: string | null): Promise<{ existing: FileInfo } | { differs: true } | null> {
  const got = await callConnection(ctx, conn, 'documents', (d) => d.searchFiles({ text: name, folderId, pageSize: 50 }));
  if (!got.ok) return null;
  const named = got.value.items.filter((f) => f.name === name && f.kind !== 'folder');
  if (named.length === 0) return null;
  const mine = ctx.memory.connections?.created ?? [];
  const sameContent = (f: FileInfo): boolean => {
    if (!sha || f.size !== file.size) return false;
    if (f.sha256) return f.sha256.toLowerCase() === sha;
    return mine.some((c) => c.connectionId === conn.id && c.id === f.id && c.sha256 === sha);
  };
  const existing = named.find(sameContent);
  return existing ? { existing } : { differs: true };
}

/** The gate's request for a stored file: the card from the store's record of it. */
export async function storedUploadGate(ctx: HostContext, a: StoredUploadArgs, picked: Picked, summary: string): Promise<ConnectionGateRequest> {
  const refused = refusedFor(ctx, picked.live.provider);
  if (refused) return refusal('file_upload', refused);
  const got = await storedFile(ctx, a.file);
  if (!got.ok) return refusal('file_upload', got.text);
  const { file } = got;
  const name = maskedName(ctx, savedName(a, file));
  const limit = ctx.ext.d.connections!.files({ connectionId: picked.live.id, userId: ctx.run.userId }).limits().maxPutBytes;
  if (file.size > limit) return refusal('file_upload', `That file is larger than an account takes (${formatBytes(limit)}).`);
  const action: QuestionAction = {
    connectionId: picked.live.id,
    connectionLabel: picked.live.label,
    tool: 'file_upload',
    summary: `save the file "${clip(name, 80)}" to ${picked.live.label}`,
    display: `save a file to "${picked.live.label}"`,
    lines: [
      { label: 'File', value: `${clip(name, 200)} (${formatBytes(file.size)})` },
      { label: 'Type', value: typeLabel(file.contentType) },
      { label: 'From', value: originText(file) },
      { label: 'Account', value: `${picked.live.label} (${picked.live.accountEmail})` },
      { label: 'Folder', value: await folderText(ctx, picked.live, a.folder_id) },
    ],
    hash: hashArgs({ tool: 'file_upload', connection: picked.live.id, source: 'file', file: file.id, name: savedName(a, file), folder: a.folder_id }),
  };
  return { tool: 'file_upload', connection: { id: picked.live.id, label: picked.live.label, provider: picked.live.provider }, capability: 'docs_write', action, summary };
}

/** The approved call: the stored file streamed into the account through a resumable session. */
export async function storedUpload(ctx: HostContext, a: StoredUploadArgs, decision: ConnectionDecision): Promise<string> {
  const conn = decision.request.connection!;
  const refused = refusedFor(ctx, conn.provider);
  if (refused) return refused;
  // The file as it is now (it may have expired since the owner was asked).
  const got = await storedFile(ctx, a.file);
  if (!got.ok) return got.text;
  const { file } = got;
  const open = ctx.ext.files!.connectionFiles!.open!;
  const name = savedName(a, file);
  const shown = maskedName(ctx, name);
  const budget = Math.min(FILE_PUT_MAX_MS, Math.max(FILE_PUT_MIN_MS, ctx.startedAt + ctx.hopAfterMs - ctx.ports.clock.now()));
  const signal = AbortSignal.any([ctx.ports.control.abortSignal, AbortSignal.timeout(budget)]);
  // E58.23: the same name and the same content already in the folder: that file is the answer, not a second copy.
  const stopped = await ctx.preflight();
  if (stopped) return stopped;
  const sha256 = await storedSha256(ctx, file.id);
  const same = a.folder_id ? await sameFileIn(ctx, conn, a.folder_id, name, file, sha256) : null;
  if (same && 'existing' in same) {
    const f = same.existing;
    await recordStep(ctx, 'file_upload', Date.now(), { connection: conn.label, source: 'file', uploaded: [stepFile(ctx, file)], name: clip(shown, 200), size: file.size, folder_id: a.folder_id, existed: true }, true, `found "${clip(shown, 80)}" (${formatBytes(file.size)}) already in the folder in ${conn.label}, with the same content: not saved again`);
    return JSON.stringify({ id: f.id, name: clip(maskedName(ctx, f.name), 200), url: f.webUrl, existed: true, note: 'A file of this name with the same content is already in the folder: use it. Nothing was uploaded.' });
  }
  const span = (outcome: string): void => ctx.ports.telemetry.toolAttributes({ [FILE_SPAN_ATTRS.outcome]: outcome === 'done' ? 'saved' : outcome, [FILE_SPAN_ATTRS.count]: 1, [FILE_SPAN_ATTRS.sizeBucket]: sizeBucket(file.size) });
  return commitCall(ctx, {
    tool: 'file_upload',
    service: 'files',
    decision,
    capability: 'docs_write',
    stepArgs: { connection: conn.label, source: 'file', uploaded: [stepFile(ctx, file)], name: clip(shown, 200), size: file.size, ...(a.folder_id ? { folder_id: a.folder_id } : {}) },
    what: `save the file "${clip(shown, 80)}" to ${conn.label}`,
    check: 'look for it with docs_search',
    long: { signal, activityMs: budget },
    // A failure before the last part created nothing; only a last part with no definite answer is open.
    unknown: (e) => e.details.outcomeUnknown === true,
    outcome: span,
    call: async (files) => {
      // Each try reads the file afresh: a stream is never sent twice.
      let opened;
      try {
        opened = await open(file.id);
      } catch {
        throw new CapabilityError('NOT_FOUND', { reason: 'STORED_FILE' });
      }
      return files.putFile({ name, contentType: file.contentType, size: file.size, stream: opened.stream, ...(a.folder_id ? { folderId: a.folder_id } : {}) });
    },
    done: (r) => {
      noteCreated(ctx, { connectionId: conn.id, id: r.id, name, size: file.size, ...(sha256 ? { sha256 } : {}) });
      const differs = same && 'differs' in same ? ' A file of the same name with different content was already in the folder: this is a second file of that name.' : '';
      return { summary: `saved the file "${clip(shown, 80)}" (${formatBytes(file.size)}) to ${conn.label}${differs ? ' (a file of that name with other content is also there)' : ''}`, text: `Saved (file_id ${r.id}).${differs}` };
    },
  });
}
