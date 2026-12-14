// The audio of a run's phone calls (E64.19, #1522; console docs/recordings.md, "Call audio"). NOT masked: stored only when the run's
// `record_calls` is on (the task's "Record call audio", or the start request's `recordCalls`), announced on the call, played only to
// its owner, never in an export, a delivery, run files, agent storage, an agent tool, a model's context or Hexactra's MCP server.
//
//   handle     the console's decision, once per placed call: a short-lived signed upload handle for that call's recording, only when
//              its run records calls. The call engine sends it to the worker with the call; the event token never carries audio.
//   putPart    one part from the worker, in order, each exactly `CALL_RECORDING_PART_BYTES` except the last; a repeated part is
//              acknowledged again; over the administrator's longest recording it is refused (413) and the recording keeps what it has.
//   complete   the call's recording ended: its parts are streamed, in order, behind a WAV header into one file, and the parts are
//              deleted once that file is stored. Never buffered: at most one chunk of one part is in memory.
//   finalizeStale  a recording the worker never completed (the worker went away) is finished from the parts it has.
//
// A recorder error never changes a call or a run: nothing here is on the call's path, and every failure is a row `note`.
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';

import { PrismaService } from '../prisma/prisma.service';
import { RUN_ARTIFACT_STORE, type RunArtifactStore } from '../tasks/run-delete.service';
import { signToken, verifyToken } from '../tasks/signed-token';
import {
  CALL_AUDIO,
  CALL_RECORDING_CONTENT_TYPE,
  CALL_RECORDING_NOTES,
  CALL_RECORDING_PART_BYTES,
  CALL_RECORDING_PART_CONTENT_TYPE,
  callAudioKey,
  callPartKey,
  callRecordingKeys,
  storedParts,
  WAV_HEADER_BYTES,
  type CallRecordingNote,
} from './call-recording-keys';
import { wavStream } from './call-audio-stream';
import { readRecordingsSettings } from './recordings.settings';

/** The upload handle's purpose (a token of another purpose never verifies here). */
export const CALL_RECORDING_HANDLE_KIND = 'call-recording-upload';
/** The playback link's purpose. */
export const CALL_RECORDING_LINK_KIND = 'call-recording';
/** A playback link lasts this long. */
export const CALL_RECORDING_LINK_TTL_S = 15 * 60;
/** The worker's upload route, under `/api/` (internal: nginx answers 404 for `/api/internal/` on the public side). */
export const CALL_RECORDING_UPLOAD_PATH = 'internal/voice-calls/v1/recording';
/** The playback route, under `/api/`. */
export const CALL_RECORDING_PLAY_PATH = 'call-recordings';
/** An upload handle lasts the call's longest length and this much more, and never more than `HANDLE_MAX_S`. */
const HANDLE_SLACK_S = 30 * 60;
const HANDLE_MAX_S = 6 * 3600;
/** A recording still `recording` this long after its last part, on a call that ended, is finished from what it has. */
export const STALE_CALL_RECORDING_MS = 30 * 60_000;
/** Or this long after its last part, whatever the call says. */
export const ABANDONED_CALL_RECORDING_MS = 6 * 3600_000;

export interface UploadClaims {
  callId: string;
  userId: string;
}

export interface UploadResult {
  status: 200 | 400 | 404 | 409 | 413 | 503;
  body: Record<string, unknown>;
}

const isNote = (n: unknown): n is CallRecordingNote => typeof n === 'string' && (CALL_RECORDING_NOTES as readonly string[]).includes(n);

@Injectable()
export class CallRecordingsService {
  private readonly log = new Logger('CallRecordings');

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(RUN_ARTIFACT_STORE) private readonly store?: RunArtifactStore,
    @Optional() private readonly systemSettings?: SystemSettingsService,
  ) {}

  private async maxBytes(): Promise<number> {
    const s = readRecordingsSettings(await this.systemSettings?.getNamespace('recordings').catch(() => undefined));
    return s.maxMinutes * 60 * CALL_AUDIO.bytesPerSecond;
  }

  /**
   * The upload handle for one placed call (`run_calls.id`), or null when its run does not record calls (or the call is unknown). Marks
   * the call `recorded`. `base` is the console's address as the worker reaches it.
   */
  async handle(callId: string, base: string, maxMinutes: number, now = Date.now()): Promise<{ url: string; token: string } | null> {
    try {
      const call = await this.prisma.runCall.findUnique({ where: { id: callId }, select: { id: true, userId: true, run: { select: { recordCalls: true } } } });
      if (!call?.run.recordCalls) return null;
      await this.prisma.runCall.update({ where: { id: call.id }, data: { recorded: true } });
      const ttl = Math.min(HANDLE_MAX_S, Math.max(1, Math.round(maxMinutes)) * 60 + HANDLE_SLACK_S);
      return { url: `${base.replace(/\/+$/, '')}/api/${CALL_RECORDING_UPLOAD_PATH}`, token: signToken(CALL_RECORDING_HANDLE_KIND, { c: call.id, u: call.userId }, ttl, now) };
    } catch (e) {
      this.log.warn(`no recording handle (${e instanceof Error ? e.name : 'error'}); the call is not recorded`);
      return null;
    }
  }

  /** The claims of an `Authorization: Bearer <handle>`, or null. */
  authorize(authorization: unknown, now = Date.now()): UploadClaims | null {
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return null;
    const claims = verifyToken(CALL_RECORDING_HANDLE_KIND, authorization.slice(7).trim(), now);
    if (!claims || typeof claims.c !== 'string' || typeof claims.u !== 'string') return null;
    return { callId: claims.c, userId: claims.u };
  }

  /** The call still records (its run's switch is on): a run that no longer exists, or another user's call, is 404. */
  private async recording(claims: UploadClaims): Promise<boolean> {
    const call = await this.prisma.runCall.findFirst({ where: { id: claims.callId, userId: claims.userId }, select: { run: { select: { recordCalls: true } } } });
    return !!call?.run.recordCalls;
  }

  async putPart(claims: UploadClaims, n: number, bytes: Buffer): Promise<UploadResult> {
    if (!(await this.recording(claims))) return { status: 404, body: { code: 'not_found' } };
    if (!this.store) return { status: 503, body: { code: 'no_storage' } };
    let rec = await this.prisma.runCallRecording.findUnique({ where: { callId: claims.callId } });
    if (!rec) {
      rec = await this.prisma.runCallRecording
        .create({ data: { callId: claims.callId, userId: claims.userId, status: 'recording', mime: CALL_RECORDING_CONTENT_TYPE } })
        .catch(() => this.prisma.runCallRecording.findUnique({ where: { callId: claims.callId } }));
    }
    if (!rec || rec.status !== 'recording') return { status: 409, body: { code: 'closed' } };
    const held = Number(rec.bytes);
    const stored = storedParts(held);
    if (n < stored) return { status: 200, body: { stored } };
    if (held % CALL_RECORDING_PART_BYTES !== 0 || n !== stored) return { status: 409, body: { code: 'out_of_order', expected: stored } };
    if (bytes.length === 0 || bytes.length % 2 !== 0 || bytes.length > CALL_RECORDING_PART_BYTES) return { status: 400, body: { code: 'bad_part' } };
    if (held + bytes.length > (await this.maxBytes())) {
      await this.prisma.runCallRecording.updateMany({ where: { id: rec.id, note: null }, data: { note: 'max_length' } });
      return { status: 413, body: { code: 'max_length' } };
    }
    await this.store.put(callPartKey(claims.userId, claims.callId, n), bytes, CALL_RECORDING_PART_CONTENT_TYPE);
    const { count } = await this.prisma.runCallRecording.updateMany({ where: { id: rec.id, bytes: held, status: 'recording' }, data: { bytes: held + bytes.length } });
    if (count === 0) return { status: 409, body: { code: 'conflict' } };
    return { status: 200, body: { stored: n + 1 } };
  }

  /** The worker's end of the recording: joins the parts. A note without any part leaves a `failed` row that says why. */
  async complete(claims: UploadClaims, rawNote: unknown): Promise<UploadResult> {
    const note = isNote(rawNote) ? rawNote : null;
    const call = await this.prisma.runCall.findFirst({ where: { id: claims.callId, userId: claims.userId }, select: { id: true, run: { select: { recordCalls: true } } } });
    if (!call) return { status: 404, body: { code: 'not_found' } };
    const rec = await this.prisma.runCallRecording.findUnique({ where: { callId: claims.callId } });
    if (!rec) {
      // A row only for a call whose run records calls: otherwise nothing is written at all.
      if (note && call.run.recordCalls) {
        await this.prisma.runCallRecording
          .create({ data: { callId: claims.callId, userId: claims.userId, status: 'failed', note, mime: CALL_RECORDING_CONTENT_TYPE, endedAt: new Date() } })
          .catch(() => undefined);
      }
      return { status: 200, body: { ok: true } };
    }
    if (rec.status !== 'recording' && rec.status !== 'processing') return { status: 200, body: { ok: true } };
    if (note && !rec.note) await this.prisma.runCallRecording.updateMany({ where: { id: rec.id, note: null }, data: { note } });
    await this.finalize(rec.id);
    return { status: 200, body: { ok: true } };
  }

  /** Streams a recording's parts, in order, into one WAV file; deletes the parts once it is stored. Safe to repeat: a recording that is no longer open is left as it is. */
  async finalize(id: string, fallbackNote: CallRecordingNote | null = null): Promise<'ready' | 'failed' | 'gone'> {
    const rec = await this.prisma.runCallRecording.findUnique({ where: { id } });
    if (!rec || (rec.status !== 'recording' && rec.status !== 'processing')) return 'gone';
    const claimed = await this.prisma.runCallRecording.updateMany({ where: { id, status: { in: ['recording', 'processing'] } }, data: { status: 'processing', ...(fallbackNote && !rec.note ? { note: fallbackNote } : {}) } });
    if (claimed.count === 0) return 'gone';
    const parts = storedParts(Number(rec.bytes));
    const removeParts = async () => {
      let failed = 0;
      for (let n = 0; n < parts; n++) await this.store?.delete(callPartKey(rec.userId, rec.callId, n)).catch(() => failed++);
      if (failed) this.log.warn(`${failed} call recording part(s) could not be deleted`);
    };
    const fail = async (why: CallRecordingNote) => {
      await this.prisma.runCallRecording.updateMany({ where: { id }, data: { status: 'failed', note: rec.note ?? fallbackNote ?? why, endedAt: rec.endedAt ?? new Date() } });
      await removeParts();
      return 'failed' as const;
    };
    const store = this.store;
    if (!store?.putStream || !store.getStream) return fail('no_storage');
    const total = Number(rec.bytes);
    if (total === 0) return fail('empty');
    const key = callAudioKey(rec.userId, rec.callId);
    // Streamed: the header with the final sizes, then each part in order; never more than one chunk of one part in memory.
    try {
      await store.putStream(key, wavStream(total, (n) => store.getStream!(callPartKey(rec.userId, rec.callId, n))), CALL_RECORDING_CONTENT_TYPE, WAV_HEADER_BYTES + total);
    } catch {
      await store.delete(key).catch(() => undefined);
      return fail('no_storage');
    }
    const done = await this.prisma.runCallRecording.updateMany({
      where: { id, status: 'processing' },
      data: { status: 'ready', objectKey: key, bytes: WAV_HEADER_BYTES + total, durationMs: Math.floor((total * 1000) / CALL_AUDIO.bytesPerSecond), mime: CALL_RECORDING_CONTENT_TYPE, endedAt: rec.endedAt ?? new Date() },
    });
    if (done.count === 0) {
      // Deleted (with its run or call) meanwhile: remove the file again.
      await store.delete(key).catch(() => undefined);
      return 'gone';
    }
    await removeParts();
    return 'ready';
  }

  /** Finishes the recordings the worker never completed (it went away mid-call). Returns how many. */
  async finalizeStale(now = Date.now()): Promise<number> {
    const rows = await this.prisma.runCallRecording.findMany({
      where: {
        status: { in: ['recording', 'processing'] },
        OR: [{ updatedAt: { lt: new Date(now - STALE_CALL_RECORDING_MS) }, call: { endedAt: { not: null } } }, { updatedAt: { lt: new Date(now - ABANDONED_CALL_RECORDING_MS) } }],
      },
      orderBy: { updatedAt: 'asc' },
      take: 50,
      select: { id: true },
    });
    let n = 0;
    for (const r of rows) {
      try {
        if ((await this.finalize(r.id, 'worker_lost')) !== 'gone') n++;
      } catch (e) {
        this.log.warn(`a stale call recording could not be finished (${e instanceof Error ? e.name : 'error'})`);
      }
    }
    return n;
  }

  /** Every object key of a recording (for a delete). */
  keys(r: { userId: string; callId: string; status: string; bytes: bigint | number; objectKey: string | null }): string[] {
    return callRecordingKeys(r);
  }
}
