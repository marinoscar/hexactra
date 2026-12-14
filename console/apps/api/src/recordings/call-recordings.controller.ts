// The routes of call audio (E64.19, #1522; console docs/recordings.md, "Call audio"):
//
//   POST /api/internal/voice-calls/v1/recording/parts/:n   the worker's parts, by the call's upload handle (`Authorization: Bearer`)
//   POST /api/internal/voice-calls/v1/recording/complete   the worker's end of the recording
//   GET  /api/runs/:id/calls/:callId/recording             the owner's view of it, with a short-lived playback link when it is ready
//   DELETE /api/runs/:id/calls/:callId/recording           the owner deletes it (audited)
//   GET  /api/call-recordings/:token                       the audio by that link (HTTP Range)
//
// THE AUDIO IS NOT MASKED. Owner-only: the run is read through `forUser`, so another user's run, an administrator's view of it and a
// call without a recording are the same 404. It is in no export, delivery, run files, agent storage, agent tool or MCP tool.
import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Logger, NotFoundException, Optional, Param, ParseIntPipe, ParseUUIDPipe, Post, Req, Res } from '@nestjs/common';
import { ApiExcludeController, ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser, Public } from '@marinoscar/platform-api/identity';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { PrismaService } from '../prisma/prisma.service';
import { RUN_ARTIFACT_STORE, type RunArtifactStore } from '../tasks/run-delete.service';
import { signToken, verifyToken } from '../tasks/signed-token';
import { sliceStream } from './call-audio-stream';
import { CALL_RECORDING_PART_BYTES, callRecordingKeys } from './call-recording-keys';
import { CALL_RECORDING_LINK_KIND, CALL_RECORDING_LINK_TTL_S, CALL_RECORDING_PLAY_PATH, CALL_RECORDING_UPLOAD_PATH, CallRecordingsService } from './call-recordings.service';
import { parseRange } from './recordings.controller';
import { readRecordingsSettings, recordingExpiresAt } from './recordings.settings';

export const CALL_RECORDING_DELETED_AUDIT_ACTION = 'runs.call_recording_deleted';
/** The multipart framing a part may carry besides its bytes. */
const PART_FRAMING_BYTES = 4096;

// ---------------------------------------------------------------------------------------------------------------------------------
// The worker's upload

type MultipartRequest = FastifyRequest & { isMultipart?: () => boolean; file?: (opts: { limits: { fileSize: number; files: number } }) => Promise<{ file: Readable & { truncated?: boolean } } | undefined> };

/** The one file part of a multipart body, at most `max` bytes; null when it is missing, too large or broke off. */
async function readPart(req: MultipartRequest, max: number): Promise<Buffer | 'too_large' | null> {
  if (typeof req.file !== 'function' || !req.isMultipart?.()) return null;
  try {
    const part = await req.file({ limits: { fileSize: max + 1, files: 1 } });
    if (!part) return null;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of part.file as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > max) {
        part.file.destroy();
        return 'too_large';
      }
      chunks.push(chunk);
    }
    if (part.file.truncated) return 'too_large';
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

@ApiExcludeController()
@Controller(CALL_RECORDING_UPLOAD_PATH)
@Public()
export class CallRecordingUploadController {
  constructor(private readonly recordings: CallRecordingsService) {}

  @Post('parts/:n')
  @HttpCode(200)
  async part(@Param('n', ParseIntPipe) n: number, @Headers('authorization') authorization: string | undefined, @Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<FastifyReply> {
    const answer = (status: number, body: Record<string, unknown>) => reply.status(status).header('cache-control', 'no-store').send(body);
    const claims = this.recordings.authorize(authorization);
    if (!claims) return answer(401, { code: 'unauthorized' });
    if (!Number.isInteger(n) || n < 0 || n > 100_000) return answer(400, { code: 'bad_part' });
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > CALL_RECORDING_PART_BYTES + PART_FRAMING_BYTES) return answer(400, { code: 'bad_part' });
    const bytes = await readPart(req as MultipartRequest, CALL_RECORDING_PART_BYTES);
    if (bytes === 'too_large' || bytes === null) return answer(400, { code: 'bad_part' });
    const r = await this.recordings.putPart(claims, n, bytes);
    return answer(r.status, r.body);
  }

  @Post('complete')
  @HttpCode(200)
  async complete(@Headers('authorization') authorization: string | undefined, @Body() body: unknown, @Res() reply: FastifyReply): Promise<FastifyReply> {
    const claims = this.recordings.authorize(authorization);
    if (!claims) return reply.status(401).header('cache-control', 'no-store').send({ code: 'unauthorized' });
    const r = await this.recordings.complete(claims, (body as { note?: unknown } | null)?.note);
    return reply.status(r.status).header('cache-control', 'no-store').send(r.body);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The owner's view

export const callRecordingViewSchema = z.object({
  status: z.enum(['recording', 'processing', 'ready', 'failed']).describe('recording: the call records; processing: the audio is being made; ready: playable; failed: no audio'),
  bytes: z.number().int(),
  durationMs: z.number().int(),
  mime: z.string(),
  note: z.string().nullable().describe('Why it ended early or holds nothing: announcement_failed, not_available, upload_failed, max_length, joined, worker_lost, empty, …'),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  expiresAt: z.string().nullable().describe('When the retention policy deletes it; null while recordings are kept indefinitely, or while it records'),
  url: z.string().nullable().describe('A same-origin path to the audio, valid until linkExpiresAt; null unless ready'),
  linkExpiresAt: z.string().nullable(),
  masked: z.literal(false).describe('Call audio is never masked'),
});
class CallRecordingViewDto extends createZodDto(callRecordingViewSchema) {}

const notFound = () => new NotFoundException({ code: 'RECORDING_NOT_FOUND', message: 'This call has no recording' });

@ApiTags('Runs')
@Controller('runs')
export class RunCallRecordingController {
  private readonly log = new Logger('RunCallRecording');

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(RUN_ARTIFACT_STORE) private readonly store?: RunArtifactStore,
    @Optional() private readonly systemSettings?: SystemSettingsService,
  ) {}

  private async own(userId: string, runId: string, callId: string) {
    const run = await this.prisma.forUser({ userId }).run.findFirst({ where: { id: runId }, select: { id: true } });
    if (!run) throw notFound();
    const rec = await this.prisma.runCallRecording.findFirst({ where: { callId, userId, call: { runId, userId } } });
    if (!rec) throw notFound();
    return rec;
  }

  @Get(':id/calls/:callId/recording')
  @Auth({ permissions: ['runs:read'] })
  @ApiOperation({
    summary: "A call's audio recording: its status, when it is deleted, and a short-lived link to play it",
    description: 'Owner only. The audio is NOT masked. The link (ready recordings only) is valid for 15 minutes and names this recording. 404 `RECORDING_NOT_FOUND` when the call has none (recording was off, or it was deleted).',
  })
  @ApiDataResponse(CallRecordingViewDto)
  async get(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Param('callId', ParseUUIDPipe) callId: string): Promise<z.infer<typeof callRecordingViewSchema>> {
    const r = await this.own(userId, id, callId);
    const settings = readRecordingsSettings(await this.systemSettings?.getNamespace('recordings').catch(() => undefined));
    const finished = r.status === 'ready' || r.status === 'failed';
    const now = Date.now();
    const playable = r.status === 'ready' && !!r.objectKey;
    return {
      status: r.status as z.infer<typeof callRecordingViewSchema>['status'],
      bytes: Number(r.bytes),
      durationMs: r.durationMs,
      mime: r.mime,
      note: r.note,
      startedAt: r.startedAt.toISOString(),
      endedAt: r.endedAt?.toISOString() ?? null,
      expiresAt: finished ? (recordingExpiresAt(r.createdAt, settings.keepDays)?.toISOString() ?? null) : null,
      url: playable ? `/api/${CALL_RECORDING_PLAY_PATH}/${signToken(CALL_RECORDING_LINK_KIND, { r: r.id, u: userId }, CALL_RECORDING_LINK_TTL_S, now)}` : null,
      linkExpiresAt: playable ? new Date(now + CALL_RECORDING_LINK_TTL_S * 1000).toISOString() : null,
      masked: false,
    };
  }

  @Delete(':id/calls/:callId/recording')
  @HttpCode(204)
  @Auth({ permissions: ['runs:delete'] })
  @ApiOperation({ summary: "Delete a call's audio recording", description: 'Owner only. The call and its masked transcript stay. Audited as `runs.call_recording_deleted`.' })
  @ApiResponse({ status: 204, description: 'Deleted.' })
  async remove(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Param('callId', ParseUUIDPipe) callId: string): Promise<void> {
    const r = await this.own(userId, id, callId);
    await this.prisma.runCallRecording.delete({ where: { id: r.id } });
    let failed = 0;
    for (const key of callRecordingKeys(r)) await this.store?.delete(key).catch(() => failed++);
    if (failed) this.log.warn(`recording of a call: ${failed} object(s) could not be deleted`);
    await this.prisma.auditEvent
      .create({ data: { actorUserId: userId, action: CALL_RECORDING_DELETED_AUDIT_ACTION, targetType: 'run', targetId: id, meta: { callId, bytes: Number(r.bytes), durationMs: r.durationMs } } })
      .catch((e) => this.log.warn(`the call recording deletion could not be audited: ${e instanceof Error ? e.name : 'error'}`));
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Playback by link

@ApiTags('Runs')
@Controller(CALL_RECORDING_PLAY_PATH)
export class CallRecordingLinkController {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(RUN_ARTIFACT_STORE) private readonly store?: RunArtifactStore,
  ) {}

  @Get(':token')
  @Public()
  @ApiOperation({
    summary: "A call's audio, by its playback link",
    description: 'No session: the signed token from `GET /runs/{id}/calls/{callId}/recording` is the authority, for 15 minutes. Streams `audio/wav` from storage (never read whole) with HTTP Range (206) and `Cache-Control: private, no-store`. An expired, altered or unknown link, and a deleted recording, are all 404.',
  })
  @ApiParam({ name: 'token', description: 'The signed token of the playback link.' })
  @ApiProduces('audio/wav')
  @ApiResponse({ status: 200, description: 'The whole recording (not masked).' })
  @ApiResponse({ status: 206, description: 'The requested byte range.' })
  @ApiResponse({ status: 404, description: '`RECORDING_LINK_INVALID`.' })
  async play(@Param('token') token: string, @Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const claims = verifyToken(CALL_RECORDING_LINK_KIND, token);
    const refused = () => new NotFoundException({ code: 'RECORDING_LINK_INVALID', message: 'This link is not valid or has expired.' });
    if (!claims || typeof claims.r !== 'string' || typeof claims.u !== 'string') throw refused();
    const rec = await this.prisma.runCallRecording.findFirst({ where: { id: claims.r, userId: claims.u, status: 'ready' }, select: { objectKey: true, mime: true, bytes: true } });
    // Streamed from storage, never read whole: the size is the row's.
    const body = rec?.objectKey && this.store?.getStream ? await this.store.getStream(rec.objectKey).catch(() => null) : null;
    if (!body) throw refused();
    const size = Number(rec!.bytes);
    reply.header('accept-ranges', 'bytes').header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer').type(rec!.mime);
    const range = parseRange(req.headers.range, size);
    if (range === 'invalid') {
      body.destroy();
      await reply.code(416).header('content-range', `bytes */${size}`).send();
      return;
    }
    if (range) {
      await reply
        .code(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${size}`)
        .header('content-length', String(range.end - range.start + 1))
        .send(Readable.from(sliceStream(body, range.start, range.end)));
      return;
    }
    await reply.header('content-length', String(size)).send(body);
  }
}
