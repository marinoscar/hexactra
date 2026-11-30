// The agent file store (E57.2, #1135; epic E57 #1133; docs/files.md): the one place every file the agent holds is kept.
//
//   - One row per file in `agent_files`, its bytes in one object `agent-files/<userId>/<id>` (ids only in the key).
//   - Owner-scoped: every read goes through `PrismaService.forUser`, and a benchmark trial sees only its own files (`FileOwner.trialId`).
//   - Streams only: a file is never held whole. Size and sha256 are computed while the bytes pass; the type is sniffed from the
//     first bytes; the size cap and the owner's quota are enforced while streaming and the write is aborted above them.
//   - A file expires `files.keepHours` after its creation. `expiresAt` is written once, by `create`; nothing here extends it,
//     and a file past it is gone for every read even before the retention job (#1136) removed it.
//   - Errors are a closed list (`AgentFileError`). With `files.enabled` off every method answers `FILES_OFF` and writes nothing.
//   - Telemetry never carries a name, a domain, a handle or an id: spans carry source, size bucket and outcome; metrics carry
//     bounded labels; the audit event carries the file id, source, size and run id.
//
// No tool, route or page lives here. Callers: retention (#1136), the Files API (#1137), the files tools (#1146), `file_read`
// (#1152), the connection file port (#1153) and the benchmark (#1159).
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';
import { SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { AgentFile, Prisma } from '@prisma/client';
import { getDomain, getHostname } from 'tldts';

import { PrismaService } from '../prisma/prisma.service';
import { agentFileKey, fileHandle, parseFileRef } from './agent-file-keys';
import { AgentFileError, isAgentFileError, type AgentFileErrorCode } from './agent-files.errors';
import { AGENT_FILE_SOURCES, AgentFileMetrics, type AgentFileRejectReason, type AgentFileSource } from './agent-files.metrics';
import { AGENT_FILE_OBJECTS, type AgentFileObjects } from './agent-files.objects';
import { filesLimits, readFilesSettings, type FilesLimits, type FilesSettings } from './agent-files.settings';
import { sanitiseFileName } from './file-name';
import { OCTET_STREAM, SNIFF_BYTES, sniffFileType } from './file-type';

export const AGENT_FILE_STATES = ['pending', 'ready', 'failed', 'deleted'] as const;
export type AgentFileState = (typeof AGENT_FILE_STATES)[number];

export const AGENT_FILE_CREATED_AUDIT_ACTION = 'agent_file.created';
export const AGENT_FILE_DELETED_AUDIT_ACTION = 'agent_file.deleted';
export const AGENT_FILE_AUDIT_TARGET = 'agent_file';

/** The quota is checked again each time this many more bytes of a write have passed. */
export const QUOTA_CHECK_BYTES = 16 * 1024 * 1024;
/** Files returned by `list` when the caller gives no limit, and the most it returns. */
export const LIST_DEFAULT = 50;
export const LIST_MAX = 200;

/**
 * Whose files. `trialId` is set only for a benchmark trial (#1159): that scope sees the trial's files and nothing else, and the
 * owner's scope (no `trialId`) never sees a trial's file.
 */
export interface FileOwner {
  userId: string;
  trialId?: string | null;
}

/** What `create` takes. The name is sanitised here; a type the caller was told is not taken (the bytes are sniffed). */
export interface CreateAgentFile {
  source: AgentFileSource;
  /** The name as a page, a provider or the owner gave it. Stored sanitised; the original is not kept. */
  name: string;
  runId?: string | null;
  chatId?: string | null;
  /** A host, an address or a domain. Stored as the registrable domain only; ignored for `source: 'owner'`. */
  origin?: string | null;
  /** The size the source announced, when it did: refused at once when it cannot fit. The stream is still measured. */
  expectedSize?: number | null;
}

/** A file's record. Never its bytes, and never its storage key. */
export interface AgentFileMeta {
  id: string;
  /** What a model and a person name the file by: `file_` and ten hex digits. */
  handle: string;
  userId: string;
  runId: string | null;
  chatId: string | null;
  trialId: string | null;
  source: AgentFileSource;
  /** Sanitised. Text a page controls: show it as data. */
  name: string;
  contentType: string;
  /** The sniffed type disagrees with the name's extension. */
  mismatch: boolean;
  size: number;
  sha256: string | null;
  originDomain: string | null;
  state: AgentFileState;
  /** Why a write failed, one of the store's codes; null otherwise. */
  failureCode: AgentFileErrorCode | null;
  createdAt: Date;
  expiresAt: Date;
  deletedAt: Date | null;
}

export interface ListAgentFiles {
  runId?: string;
  chatId?: string;
  source?: AgentFileSource;
  /** 1 to 200; 50 when absent. */
  limit?: number;
  /** `nextCursor` of the page before. */
  cursor?: string;
}

export interface AgentFileUsage {
  /** Ready, unexpired files in this scope. */
  files: number;
  /** Their bytes. */
  bytes: number;
  /** Bytes that count against the owner's quota: every ready, unexpired file of the user, trials included. */
  quotaUsedBytes: number;
  quotaBytes: number;
  maxFileBytes: number;
}

export interface WriteOptions {
  /** A lower cap than `files.maxFileMb` for this write (a per-run limit, a fixture limit). It can only lower the cap. */
  maxBytes?: number;
}

type Outcome = 'ok' | Lowercase<AgentFileErrorCode> | 'source_failed';

/** The size of a file as a bounded label. */
export function sizeBucket(bytes: number): string {
  const MB = 1024 * 1024;
  if (bytes <= 0) return 'empty';
  if (bytes < MB) return 'lt_1mb';
  if (bytes < 10 * MB) return 'lt_10mb';
  if (bytes < 100 * MB) return 'lt_100mb';
  if (bytes < 500 * MB) return 'lt_500mb';
  return 'gte_500mb';
}

/** The registrable domain of a host, an address or a domain; a bare host (an IP address, `localhost`) as it is; null for anything else. */
export function originDomainOf(origin: string | null | undefined): string | null {
  const text = (origin ?? '').trim().toLowerCase();
  if (!text || text.length > 2048) return null;
  const domain = getDomain(text) ?? getHostname(text);
  return domain && domain.length <= 253 && /^[a-z0-9.:\-[\]_]+$/.test(domain) ? domain : null;
}

const tracer = () => trace.getTracer('hexactra-console.agent-files');

@Injectable()
export class AgentFilesService {
  private readonly log = new Logger(AgentFilesService.name);
  /** Files this process is writing: a second write of the same pending file is refused. */
  private readonly writing = new Set<string>();
  /** The clock; a test replaces it. */
  protected now: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: AgentFileMetrics,
    @Optional() private readonly systemSettings?: SystemSettingsService,
    @Optional() @Inject(AGENT_FILE_OBJECTS) private readonly objects?: AgentFileObjects,
  ) {}

  // ── settings ────────────────────────────────────────────────────────────────

  /** The `files` settings in force. A setting that cannot be read takes its default. */
  async settings(): Promise<FilesSettings> {
    let raw: unknown;
    try {
      raw = await this.systemSettings?.getNamespace('files');
    } catch (err) {
      this.log.warn(`files settings could not be read; defaults apply (${errorName(err)})`);
    }
    return readFilesSettings(raw);
  }

  /** Whether the store can hold a file right now: `files.enabled` is on and there is storage. What a host binds file tools on (#1146). */
  async available(): Promise<boolean> {
    return (await this.settings()).enabled && this.objects !== undefined;
  }

  /** The limits in force, or `FILES_OFF`. `storing` counts the refusal: a file was turned away, not merely not listed. */
  private async limits(storing = false): Promise<FilesLimits> {
    const limits = filesLimits(await this.settings());
    if (!limits.enabled) {
      if (storing) this.metrics.rejected('files_off');
      throw new AgentFileError('FILES_OFF');
    }
    return limits;
  }

  // ── writing ─────────────────────────────────────────────────────────────────

  /**
   * A new `pending` file: the row only, no bytes. `expiresAt` is fixed here. Refused with `QUOTA_EXCEEDED` when the owner has no
   * room left (or `expectedSize` does not fit), `FILE_TOO_LARGE` when `expectedSize` is over the cap. Follow it with `write`.
   */
  async create(owner: FileOwner, input: CreateAgentFile): Promise<AgentFileMeta> {
    const limits = await this.limits(true);
    if (!AGENT_FILE_SOURCES.includes(input.source)) throw new TypeError('unknown agent file source');
    if (!this.objects) throw this.reject('STORAGE_UNAVAILABLE');
    const expected = typeof input.expectedSize === 'number' && input.expectedSize > 0 ? input.expectedSize : 0;
    if (expected > limits.maxFileBytes) throw this.reject('FILE_TOO_LARGE');
    const used = await this.quotaUsed(owner.userId);
    if (used >= limits.ownerQuotaBytes || used + expected > limits.ownerQuotaBytes) throw this.reject('QUOTA_EXCEEDED');

    const createdAt = this.now();
    const data = {
      userId: owner.userId,
      trialId: owner.trialId ?? null,
      runId: input.runId ?? null,
      chatId: input.chatId ?? null,
      source: input.source,
      name: sanitiseFileName(input.name),
      originDomain: input.source === 'owner' ? null : originDomainOf(input.origin),
      state: 'pending',
      createdAt,
      // Written once, here. Nothing else in this file sets it.
      expiresAt: new Date(createdAt.getTime() + limits.keepMs),
    };
    // The handle is the first ten hex digits of a random id: unique per owner, so a clash takes a new id.
    for (let attempt = 0; ; attempt++) {
      const id = randomUUID();
      try {
        const row = await this.db(owner).agentFile.create({ data: { ...data, id, handle: fileHandle(id), storageKey: agentFileKey(owner.userId, id) } });
        return view(row);
      } catch (err) {
        if (attempt < 4 && (err as { code?: string }).code === 'P2002') continue;
        throw err;
      }
    }
  }

  /**
   * Stores the bytes of a `pending` file and makes it `ready`. The stream is consumed as it arrives and never held whole:
   * size and sha256 are computed on the way, the type is sniffed from the first bytes, and the write is aborted the moment it
   * passes the size cap (`FILE_TOO_LARGE`) or the owner's quota (`QUOTA_EXCEEDED`). The quota is decided once more at the end
   * under a lock per owner, so of two writes that together exceed it exactly one succeeds.
   *
   * On any failure the partial object is deleted, the row is `failed` with the code, and the error is thrown: an
   * `AgentFileError`, or the source stream's own error when the stream being stored broke off.
   */
  async write(owner: FileOwner, ref: string, body: Readable, opts: WriteOptions = {}): Promise<AgentFileMeta> {
    let row: AgentFile;
    let limits: FilesLimits;
    try {
      limits = await this.limits(true);
      row = await this.find(owner, ref);
      if (row.state !== 'pending' || this.writing.has(row.id)) throw new AgentFileError('FILE_NOT_FOUND');
      if (row.expiresAt.getTime() <= this.now().getTime()) throw new AgentFileError('FILE_EXPIRED');
    } catch (err) {
      body.destroy();
      throw err;
    }
    const id = row.id;
    this.writing.add(id);
    const source = row.source as AgentFileSource;
    return tracer().startActiveSpan('agent_files.write', async (span) => {
      span.setAttribute('agent_files.source', source);
      let size = 0;
      try {
        const done = await this.store(owner, row, body, limits, opts, (n) => (size = n));
        this.endSpan(span, 'ok', done.size);
        this.metrics.stored(source, done.size);
        await this.audit(owner.userId, AGENT_FILE_CREATED_AUDIT_ACTION, done);
        return done;
      } catch (err) {
        const outcome: Outcome = isAgentFileError(err) ? (err.code.toLowerCase() as Outcome) : 'source_failed';
        this.endSpan(span, outcome, size);
        throw err;
      } finally {
        this.writing.delete(id);
      }
    });
  }

  /** `create` then `write`: the usual way to store a stream. */
  async put(owner: FileOwner, input: CreateAgentFile, body: Readable, opts: WriteOptions = {}): Promise<AgentFileMeta> {
    let created: AgentFileMeta;
    try {
      created = await this.create(owner, input);
    } catch (err) {
      body.destroy();
      throw err;
    }
    return this.write(owner, created.id, body, opts);
  }

  private async store(owner: FileOwner, row: AgentFile, body: Readable, limits: FilesLimits, opts: WriteOptions, progress: (size: number) => void): Promise<AgentFileMeta> {
    const { userId } = owner;
    const key = row.storageKey ?? agentFileKey(userId, row.id);
    const cap = Math.min(limits.maxFileBytes, typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? opts.maxBytes : Infinity);
    const hash = createHash('sha256');
    let size = 0;
    let checkedAt = 0;
    /** Why this write stops, decided here and never read from a provider's error. */
    let refusal: AgentFileErrorCode | null = null;
    let sourceError: unknown;
    let sourceFailed = false;

    const refuse = (code: AgentFileErrorCode): AgentFileError => {
      refusal = code;
      return new AgentFileError(code);
    };
    const take = async (chunk: Buffer): Promise<Buffer> => {
      size += chunk.length;
      progress(size);
      if (size > cap) throw refuse('FILE_TOO_LARGE');
      if (size - checkedAt >= QUOTA_CHECK_BYTES) {
        checkedAt = size;
        if ((await this.quotaUsed(userId)) + size > limits.ownerQuotaBytes) throw refuse('QUOTA_EXCEEDED');
      }
      hash.update(chunk);
      return chunk;
    };
    const source = body[Symbol.asyncIterator]();
    const next = async (): Promise<Buffer | null> => {
      try {
        const r = await source.next();
        if (r.done) return null;
        return Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value as Uint8Array | string);
      } catch (err) {
        sourceFailed = true;
        sourceError = err;
        throw err;
      }
    };

    try {
      // The first bytes decide the type, which the object is stored with: they are read before the upload starts.
      const first: Buffer[] = [];
      let firstBytes = 0;
      let ended = false;
      while (firstBytes < SNIFF_BYTES) {
        const chunk = await next();
        if (!chunk) {
          ended = true;
          break;
        }
        first.push(await take(chunk));
        firstBytes += chunk.length;
      }
      const head = Buffer.concat(first);
      const sniffed = sniffFileType(head.subarray(0, SNIFF_BYTES), row.name);

      const rest = async function* (): AsyncGenerator<Buffer> {
        if (head.length > 0) yield head;
        while (!ended) {
          const chunk = await next();
          if (!chunk) return;
          yield await take(chunk);
        }
      };
      await this.objects!.put(key, Readable.from(rest(), { objectMode: false }), sniffed.contentType);
      if (refusal || sourceFailed) throw new Error('the stream ended early');

      const sha256 = hash.digest('hex');
      const result = await this.prisma.$transaction(
        async (tx) => {
          await lockOwner(tx, userId);
          const used = await sumLive(tx, userId, this.now());
          if (used + size > limits.ownerQuotaBytes) return 'quota' as const;
          const n = await tx.agentFile.updateMany({
            where: { id: row.id, userId, state: 'pending' },
            data: { state: 'ready', size: BigInt(size), sha256, contentType: sniffed.contentType, mismatch: sniffed.mismatch, failureCode: null },
          });
          return n.count === 1 ? ('ready' as const) : ('gone' as const);
        },
        { maxWait: 60_000, timeout: 60_000 },
      );
      if (result === 'quota') throw refuse('QUOTA_EXCEEDED');
      // Deleted while it was written: the bytes go too.
      if (result === 'gone') throw refuse('FILE_NOT_FOUND');
      return view(await this.db(owner).agentFile.findFirstOrThrow({ where: { id: row.id } }));
    } catch (err) {
      body.destroy();
      const code: AgentFileErrorCode | null = refusal ?? (sourceFailed ? null : isAgentFileError(err) ? err.code : 'STORAGE_UNAVAILABLE');
      const reason = (code ? code.toLowerCase() : 'source_failed') as AgentFileRejectReason;
      if (code === 'STORAGE_UNAVAILABLE') this.log.warn(`a file could not be stored (${errorName(err)})`);
      const gone = await this.deleteObject(key);
      if (code !== 'FILE_NOT_FOUND') {
        this.metrics.rejected(reason);
        const failed = await this.prisma.agentFile
          .updateMany({ where: { id: row.id, userId, state: 'pending' }, data: { state: 'failed', failureCode: code, ...(gone ? { storageKey: null } : {}) } })
          .catch(() => ({ count: 0 }));
        if (failed.count) this.metrics.counted('failed');
      } else if (gone) {
        await this.prisma.agentFile.updateMany({ where: { id: row.id, userId, state: 'deleted' }, data: { storageKey: null } }).catch(() => undefined);
      }
      if (sourceFailed) throw sourceError;
      throw new AgentFileError(code ?? 'STORAGE_UNAVAILABLE');
    }
  }

  // ── reading ─────────────────────────────────────────────────────────────────

  /**
   * One file's record, by id or handle. `FILE_NOT_FOUND` for another owner's file, another scope's, or none; `FILE_EXPIRED` once it
   * is past `expiresAt`, whether or not the retention job removed it yet. A `pending` or `failed` file is returned with its state.
   */
  async get(owner: FileOwner, ref: string): Promise<AgentFileMeta> {
    await this.limits();
    return view(this.live(await this.find(owner, ref)));
  }

  /** A `ready` file's record and its bytes as a stream. The caller consumes or destroys the stream. */
  async open(owner: FileOwner, ref: string): Promise<{ meta: AgentFileMeta; stream: Readable }> {
    await this.limits();
    return tracer().startActiveSpan('agent_files.open', async (span) => {
      let size = 0;
      try {
        const row = this.live(await this.find(owner, ref));
        span.setAttribute('agent_files.source', row.source);
        if (row.state !== 'ready' || !row.storageKey) throw new AgentFileError('FILE_NOT_FOUND');
        size = Number(row.size);
        if (!this.objects) throw new AgentFileError('STORAGE_UNAVAILABLE');
        let stream: Readable;
        try {
          stream = await this.objects.get(row.storageKey);
        } catch (err) {
          this.log.warn(`a stored file could not be opened (${errorName(err)})`);
          throw new AgentFileError('STORAGE_UNAVAILABLE');
        }
        this.endSpan(span, 'ok', size);
        return { meta: view(row), stream };
      } catch (err) {
        this.endSpan(span, isAgentFileError(err) ? (err.code.toLowerCase() as Outcome) : 'storage_unavailable', size);
        throw err;
      }
    });
  }

  /** The scope's `ready`, unexpired files, newest first. */
  async list(owner: FileOwner, filter: ListAgentFiles = {}): Promise<{ items: AgentFileMeta[]; nextCursor: string | null }> {
    await this.limits();
    const take = Math.max(1, Math.min(LIST_MAX, Math.trunc(filter.limit ?? LIST_DEFAULT)));
    const cursor = filter.cursor ? parseFileRef(filter.cursor) : null;
    const rows = await this.db(owner).agentFile.findMany({
      where: {
        ...this.scope(owner),
        state: 'ready',
        expiresAt: { gt: this.now() },
        ...(filter.runId ? { runId: filter.runId } : {}),
        ...(filter.chatId ? { chatId: filter.chatId } : {}),
        ...(filter.source ? { source: filter.source } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(cursor && 'id' in cursor ? { cursor: { id: cursor.id }, skip: 1 } : {}),
    });
    const items = rows.slice(0, take);
    return { items: items.map(view), nextCursor: rows.length > take ? items[items.length - 1]!.id : null };
  }

  /** How much the scope holds, and the limits in force. */
  async usage(owner: FileOwner): Promise<AgentFileUsage> {
    const limits = await this.limits();
    const now = this.now();
    const agg = await this.db(owner).agentFile.aggregate({ where: { ...this.scope(owner), state: 'ready', expiresAt: { gt: now } }, _sum: { size: true }, _count: true });
    return {
      files: agg._count,
      bytes: Number(agg._sum.size ?? 0),
      quotaUsedBytes: await this.quotaUsed(owner.userId),
      quotaBytes: limits.ownerQuotaBytes,
      maxFileBytes: limits.maxFileBytes,
    };
  }

  // ── deleting ────────────────────────────────────────────────────────────────

  /**
   * Deletes a file now: the row becomes `deleted`, then its object is removed. An object that could not be removed keeps the
   * row's `storageKey`, and the retention job (#1136) removes it later. An expired file can still be deleted.
   */
  async remove(owner: FileOwner, ref: string): Promise<void> {
    await this.limits();
    const row = await this.find(owner, ref);
    const n = await this.db(owner).agentFile.updateMany({ where: { id: row.id, state: { not: 'deleted' } }, data: { state: 'deleted', deletedAt: this.now() } });
    if (n.count === 0) throw new AgentFileError(this.expired(row) ? 'FILE_EXPIRED' : 'FILE_NOT_FOUND');
    if (row.storageKey && (await this.deleteObject(row.storageKey))) {
      await this.db(owner).agentFile.updateMany({ where: { id: row.id }, data: { storageKey: null } });
    }
    this.metrics.counted('deleted');
    await this.audit(owner.userId, AGENT_FILE_DELETED_AUDIT_ACTION, view(row));
  }

  /**
   * Deletes every file of one benchmark trial's scope (#1159): what the trial was given and what its run stored, in any state. Called when
   * the trial ends (the benchmark's grader), so a trial leaves no file behind; the retention job sweeps a finished trial's files too, for a
   * process that died first. Works while files are switched off (a trial's files must go then too) and never touches the owner's scope.
   * An object that could not be removed keeps its row's key for the retention job. Returns how many files it deleted.
   */
  async removeTrial(owner: { userId: string; trialId: string }): Promise<number> {
    if (!owner.trialId) throw new TypeError('removeTrial needs a trial');
    const scope = { userId: owner.userId, trialId: owner.trialId };
    const rows = await this.db(owner).agentFile.findMany({ where: { ...scope, state: { not: 'deleted' } }, select: { id: true, storageKey: true } });
    if (rows.length === 0) return 0;
    const { count } = await this.db(owner).agentFile.updateMany({ where: { ...scope, id: { in: rows.map((r) => r.id) }, state: { not: 'deleted' } }, data: { state: 'deleted', deletedAt: this.now() } });
    const gone: string[] = [];
    for (const r of rows) if (!r.storageKey || (await this.deleteObject(r.storageKey))) gone.push(r.id);
    if (gone.length > 0) await this.db(owner).agentFile.updateMany({ where: { ...scope, id: { in: gone }, state: 'deleted' }, data: { storageKey: null } });
    this.metrics.counted('deleted', count);
    return count;
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private db(owner: FileOwner) {
    return this.prisma.forUser({ userId: owner.userId });
  }

  /** The owner's own files, or one trial's: never both. */
  private scope(owner: FileOwner): { userId: string; trialId: string | null } {
    return { userId: owner.userId, trialId: owner.trialId ?? null };
  }

  private async find(owner: FileOwner, ref: string): Promise<AgentFile> {
    const parsed = parseFileRef(ref);
    if (!parsed) throw new AgentFileError('FILE_NOT_FOUND');
    const row = await this.db(owner).agentFile.findFirst({ where: { ...this.scope(owner), ...parsed } });
    if (!row) throw new AgentFileError('FILE_NOT_FOUND');
    return row;
  }

  private expired(row: AgentFile): boolean {
    return row.expiresAt.getTime() <= this.now().getTime();
  }

  /** The row when it can still be read; `FILE_EXPIRED` past its expiry, `FILE_NOT_FOUND` when the owner deleted it. */
  private live(row: AgentFile): AgentFile {
    if (this.expired(row)) throw new AgentFileError('FILE_EXPIRED');
    if (row.state === 'deleted') throw new AgentFileError('FILE_NOT_FOUND');
    return row;
  }

  /** Bytes that count against the user's quota: every ready, unexpired file, trials included. */
  private quotaUsed(userId: string): Promise<number> {
    return sumLive(this.prisma, userId, this.now());
  }

  private reject(code: Exclude<AgentFileErrorCode, 'FILE_NOT_FOUND' | 'FILE_EXPIRED' | 'FILES_OFF'>): AgentFileError {
    this.metrics.rejected(code.toLowerCase() as AgentFileRejectReason);
    return new AgentFileError(code);
  }

  /** True when the object is gone (or there is no storage to hold one). */
  private async deleteObject(key: string): Promise<boolean> {
    if (!this.objects) return true;
    try {
      await this.objects.delete(key);
      return true;
    } catch (err) {
      this.log.warn(`a file's object could not be deleted; the retention job retries (${errorName(err)})`);
      return false;
    }
  }

  private endSpan(span: Span, outcome: Outcome, size: number): void {
    span.setAttribute('agent_files.size_bucket', sizeBucket(size));
    span.setAttribute('agent_files.outcome', outcome);
    if (outcome !== 'ok') span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  }

  /** File id, source, size and run id. Never a name, a domain or a type. */
  private async audit(userId: string, action: string, file: AgentFileMeta): Promise<void> {
    try {
      await this.prisma.auditEvent.create({
        data: { actorUserId: userId, action, targetType: AGENT_FILE_AUDIT_TARGET, targetId: file.id, meta: { fileId: file.id, source: file.source, size: file.size, runId: file.runId } as Prisma.InputJsonValue },
      });
    } catch (err) {
      this.log.warn(`${action}: the audit record could not be written (${errorName(err)})`);
    }
  }
}

type Db = Pick<Prisma.TransactionClient, 'agentFile'>;

/** One user's finishing writes run one after another, so the quota holds under concurrent writes. */
async function lockOwner(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-files:${userId}`}, 0))`;
}

async function sumLive(db: Db, userId: string, now: Date): Promise<number> {
  const agg = await db.agentFile.aggregate({ where: { userId, state: 'ready', expiresAt: { gt: now } }, _sum: { size: true } });
  return Number(agg._sum.size ?? 0);
}

/** An error's class name: never its message, which may carry a key or provider text. */
const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'error');

export function view(r: AgentFile): AgentFileMeta {
  return {
    id: r.id,
    handle: r.handle,
    userId: r.userId,
    runId: r.runId,
    chatId: r.chatId,
    trialId: r.trialId,
    source: r.source as AgentFileSource,
    name: r.name,
    contentType: r.contentType || OCTET_STREAM,
    mismatch: r.mismatch,
    size: Number(r.size),
    sha256: r.sha256,
    originDomain: r.originDomain,
    state: r.state as AgentFileState,
    failureCode: (r.failureCode as AgentFileErrorCode | null) ?? null,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    deletedAt: r.deletedAt,
  };
}
