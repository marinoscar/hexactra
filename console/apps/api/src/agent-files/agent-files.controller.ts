// The Files API (E57.4, #1137; epic E57 #1133; docs/files.md): how the owner reaches the files their agent holds.
//
//   - Owner-scoped: every route reads through `AgentFilesService` as `{ userId }`, so another user's file, a benchmark trial's
//     file and a file that never existed are the same 404.
//   - Streams only: an upload goes from the request to the store as it arrives, and a download from the store to the socket.
//     Neither is ever held whole, for a file of any size.
//   - Bytes leave through one door: a signed link valid 15 minutes that names one file of one owner. They are always served as an
//     attachment, as `application/octet-stream`, with `nosniff` and a sandboxing policy: a stored HTML file is never rendered in
//     the console's origin.
//   - Errors are the store's closed codes (agent-files.http.ts). A sentence never carries a name or a provider's text.
import { PassThrough, Readable, Transform } from 'node:stream';

import { Controller, Delete, Get, HttpCode, HttpException, Logger, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser, Public } from '@marinoscar/platform-api/identity';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { parseRange } from '../recordings/recordings.controller';
import { signToken, verifyToken } from '../tasks/signed-token';
import { isAgentFileError } from './agent-files.errors';
import { FILE_LINK_INVALID_MESSAGE, FILE_UPLOAD_FAILED_MESSAGE, FILE_UPLOAD_INVALID_MESSAGE, asHttp, fileHttpError } from './agent-files.http';
import { FILE_CONTENT_PATH_PREFIX } from './agent-files.paths';
import { AgentFileResponseDto, FileLinkResponseDto, FilePageResponseDto, FileUsageResponseDto, ListFilesQueryDto, agentFileView, type AgentFileView, type FileUsageView } from './agent-files.schemas';
import { AgentFilesService } from './agent-files.service';
import { filesLimits } from './agent-files.settings';

/** A download link lasts this long. */
export const FILE_LINK_TTL_S = 15 * 60;
/** The purpose of a download link's token: a token made for anything else never verifies as one. */
export const FILE_LINK_KIND = 'agent-file';
/** Room for the multipart framing around the largest file: a request longer than the cap plus this is refused before it is read. */
export const UPLOAD_FRAMING_BYTES = 1024 * 1024;

const FILE_REF = 'The file: its id, or its handle (`file_` and ten hex digits).';

/** The `Content-Disposition` of a download: always an attachment; an ASCII fallback name and the full name per RFC 5987. */
export function attachmentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** Passes bytes `start` to `end` (inclusive) of what flows through it and drops the rest. */
export function sliceStream(start: number, end: number): Transform {
  let seen = 0;
  let ended = false;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      const from = Math.max(start - seen, 0);
      const to = Math.min(end + 1 - seen, chunk.length);
      seen += chunk.length;
      if (to > from) this.push(chunk.subarray(from, to));
      // Everything asked for has passed: end here; the caller stops reading the source.
      if (seen > end && !ended) {
        ended = true;
        this.push(null);
      }
      done();
    },
  });
}

@ApiTags('Agent files')
@Controller('files')
export class AgentFilesController {
  private readonly log = new Logger('AgentFiles');

  constructor(private readonly files: AgentFilesService) {}

  @Get()
  @ApiDataResponse(FilePageResponseDto)
  @Auth({ permissions: ['files:read'] })
  @ApiOperation({
    summary: 'List the files your agent holds',
    description:
      'Your stored files that have not expired, newest first: what the agent downloaded, what you added, and what came from an account, mail, a tool or the web. Metadata only. ' +
      'A file name is text a web page may have chosen: show it as text. `409 FILES_OFF` while agent files are switched off.',
  })
  async list(@CurrentUser('id') userId: string, @Query() q: ListFilesQueryDto): Promise<{ items: AgentFileView[]; nextCursor: string | null }> {
    const page = await asHttp(() => this.files.list({ userId }, q));
    return { items: page.items.map(agentFileView), nextCursor: page.nextCursor };
  }

  @Get('usage')
  @ApiDataResponse(FileUsageResponseDto)
  @Auth({ permissions: ['files:read'] })
  @ApiOperation({
    summary: 'How much file storage you use, and the limits',
    description: 'Your files and bytes, your quota, the largest file allowed and how many hours a file is kept. Answers also while agent files are switched off (`enabled: false`, zero counts), so a page can say so.',
  })
  async usage(@CurrentUser('id') userId: string): Promise<FileUsageView> {
    const settings = await this.files.settings();
    const limits = filesLimits(settings);
    if (!settings.enabled) return { enabled: false, files: 0, bytes: 0, quotaUsedBytes: 0, quotaBytes: limits.ownerQuotaBytes, maxFileBytes: limits.maxFileBytes, keepHours: settings.keepHours };
    const u = await asHttp(() => this.files.usage({ userId }));
    return { enabled: true, files: u.files, bytes: u.bytes, quotaUsedBytes: u.quotaUsedBytes, quotaBytes: u.quotaBytes, maxFileBytes: u.maxFileBytes, keepHours: settings.keepHours };
  }

  @Get(':id')
  @ApiDataResponse(AgentFileResponseDto)
  @Auth({ permissions: ['files:read'] })
  @ApiParam({ name: 'id', description: FILE_REF })
  @ApiOperation({ summary: "One file's details", description: "Metadata only. `404 FILE_NOT_FOUND` for a file that is not yours or was deleted; `410 FILE_EXPIRED` once it is past its expiry." })
  async get(@CurrentUser('id') userId: string, @Param('id') ref: string): Promise<AgentFileView> {
    return agentFileView(await asHttp(() => this.files.get({ userId }, ref)));
  }

  @Post()
  @ApiDataResponse(AgentFileResponseDto, { status: 201 })
  @Auth({ permissions: ['files:write'] })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary', description: 'The file. Its name is the part\'s file name.' } } } })
  @ApiOperation({
    summary: 'Give your agent a file of your own',
    description:
      '`multipart/form-data` with one file part. The file is stored as it arrives (`source: owner`), its name sanitised and its type read from its bytes; it lives as long as any agent file. ' +
      '`413 FILE_TOO_LARGE` above the largest file allowed (500 MB by default), refused while it streams; `409 QUOTA_EXCEEDED` with no room left; `400 FILE_UPLOAD_INVALID` without a file part; `400 FILE_UPLOAD_FAILED` when the upload broke off. On any refusal nothing is kept.',
  })
  async upload(@CurrentUser('id') userId: string, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply): Promise<AgentFileView> {
    // Refused requests are not read to their end: the connection is closed with the answer.
    const refuse = (err: HttpException): HttpException => {
      reply.header('connection', 'close');
      return err;
    };
    const limits = filesLimits(await this.files.settings());
    if (!limits.enabled) throw refuse(fileHttpError('FILES_OFF'));
    const multipart = req as FastifyRequest & { isMultipart?: () => boolean; file?: (opts: { limits: { fileSize: number; files: number } }) => Promise<{ file: Readable; filename?: string } | undefined> };
    // The multipart plugin is registered with the storage slice (main.ts): without it there is no storage either.
    if (typeof multipart.file !== 'function') throw refuse(fileHttpError('STORAGE_UNAVAILABLE'));
    if (!multipart.isMultipart?.()) throw refuse(new HttpException({ code: 'FILE_UPLOAD_INVALID', message: FILE_UPLOAD_INVALID_MESSAGE }, 400));
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limits.maxFileBytes + UPLOAD_FRAMING_BYTES) throw refuse(fileHttpError('FILE_TOO_LARGE'));

    // One byte over the cap is let through, so that the store itself refuses the file (and counts and records why).
    let part: { file: Readable; filename?: string } | undefined;
    try {
      part = await multipart.file({ limits: { fileSize: limits.maxFileBytes + 1, files: 1 } });
    } catch {
      throw refuse(new HttpException({ code: 'FILE_UPLOAD_INVALID', message: FILE_UPLOAD_INVALID_MESSAGE }, 400));
    }
    if (!part) throw refuse(new HttpException({ code: 'FILE_UPLOAD_INVALID', message: FILE_UPLOAD_INVALID_MESSAGE }, 400));
    try {
      return agentFileView(await this.files.put({ userId }, { source: 'owner', name: part.filename || 'file' }, part.file));
    } catch (err) {
      part.file.destroy();
      if (isAgentFileError(err)) throw refuse(fileHttpError(err.code));
      if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw refuse(fileHttpError('FILE_TOO_LARGE'));
      // The request stream broke off (the client went away, the body was cut): the store already dropped what arrived.
      this.log.warn(`an upload broke off (${err instanceof Error ? err.name : 'error'})`);
      throw refuse(new HttpException({ code: 'FILE_UPLOAD_FAILED', message: FILE_UPLOAD_FAILED_MESSAGE }, 400));
    }
  }

  @Post(':id/link')
  @HttpCode(200)
  @ApiDataResponse(FileLinkResponseDto)
  @Auth({ permissions: ['files:download'] })
  @ApiParam({ name: 'id', description: FILE_REF })
  @ApiOperation({
    summary: 'A short-lived link to download a file',
    description:
      'A stored file only. The link is valid for 15 minutes (or until the file expires, if sooner), names this one file and needs no token: fetch it, or open it in the browser. ' +
      'The bytes are always sent as an attachment. Not offered to hosted AI apps: file content never leaves through MCP.',
  })
  async link(@CurrentUser('id') userId: string, @Param('id') ref: string): Promise<{ url: string; expiresAt: string }> {
    const file = await asHttp(() => this.files.get({ userId }, ref));
    if (file.state !== 'ready') throw fileHttpError('FILE_NOT_FOUND');
    const now = Date.now();
    const token = signToken(FILE_LINK_KIND, { f: file.id, u: userId }, FILE_LINK_TTL_S, now);
    return { url: `${FILE_CONTENT_PATH_PREFIX}${token}`, expiresAt: new Date(Math.min(now + FILE_LINK_TTL_S * 1000, file.expiresAt.getTime())).toISOString() };
  }

  @Delete(':id')
  @HttpCode(204)
  @Auth({ permissions: ['files:delete'] })
  @ApiParam({ name: 'id', description: FILE_REF })
  @ApiOperation({ summary: 'Delete a file now', description: 'The file and its bytes are removed at once, before its expiry. `404 FILE_NOT_FOUND` for a file that is not yours or is already deleted; `410 FILE_EXPIRED` once it is past its expiry (the cleanup removes it).' })
  @ApiResponse({ status: 204, description: 'Deleted.' })
  async remove(@CurrentUser('id') userId: string, @Param('id') ref: string): Promise<void> {
    await asHttp(async () => {
      // `get` first: an expired file answers FILE_EXPIRED here as on every other route.
      await this.files.get({ userId }, ref);
      await this.files.remove({ userId }, ref);
    });
  }

  @Get('content/:token')
  @Public()
  @ApiOperation({
    summary: "A file's bytes, by its download link",
    description:
      'No session: the signed token from `POST /files/{id}/link` is the authority, for 15 minutes, for that one file. Streams the bytes as `application/octet-stream` with `Content-Disposition: attachment`, ' +
      '`X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`; HTTP Range is supported (206). An expired, altered or unknown link is `404 FILE_LINK_INVALID`; a deleted file `404 FILE_NOT_FOUND`; an expired file `410 FILE_EXPIRED`.',
  })
  @ApiParam({ name: 'token', description: 'The signed token of the download link.' })
  @ApiProduces('application/octet-stream')
  @ApiResponse({ status: 200, description: 'The whole file, as an attachment.' })
  @ApiResponse({ status: 206, description: 'The requested byte range.' })
  @ApiResponse({ status: 404, description: '`FILE_LINK_INVALID` or `FILE_NOT_FOUND`.' })
  @ApiResponse({ status: 410, description: '`FILE_EXPIRED`.' })
  @ApiResponse({ status: 416, description: 'The range cannot be satisfied.' })
  async content(@Param('token') token: string, @Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const claims = verifyToken(FILE_LINK_KIND, token);
    if (!claims || typeof claims.f !== 'string' || typeof claims.u !== 'string') throw new HttpException({ code: 'FILE_LINK_INVALID', message: FILE_LINK_INVALID_MESSAGE }, 404);
    const owner = { userId: claims.u };
    // The range is decided from the record, before the object is opened: a refused range opens nothing.
    const meta = await asHttp(() => this.files.get(owner, claims.f as string));
    if (meta.state !== 'ready') throw fileHttpError('FILE_NOT_FOUND');
    const range = parseRange(req.headers.range, meta.size);
    // Opened before any header is set: a file that cannot be opened is answered as an ordinary JSON error, not as an attachment.
    const stream = range === 'invalid' ? null : (await asHttp(() => this.files.open(owner, meta.id))).stream;
    reply
      .header('accept-ranges', 'bytes')
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      // Belt and braces with the attachment: were a browser ever to show it, it would be a sandboxed document with nothing allowed.
      .header('content-security-policy', "sandbox; default-src 'none'")
      .header('content-disposition', attachmentDisposition(meta.name))
      .type('application/octet-stream');
    if (!stream) {
      await reply.code(416).header('content-range', `bytes */${meta.size}`).send();
      return;
    }
    // The client going away stops the read from storage.
    reply.raw.on('close', () => stream.destroy());
    if (range && range !== 'invalid') {
      const part = sliceStream(range.start, range.end);
      // Once the part has ended, nothing more is read from storage.
      part.on('end', () => stream.destroy());
      stream.on('error', (err) => part.destroy(err));
      stream.pipe(part);
      await reply
        .code(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${meta.size}`)
        .header('content-length', range.end - range.start + 1)
        .send(part);
      return;
    }
    const body = new PassThrough();
    stream.on('error', (err) => body.destroy(err));
    stream.pipe(body);
    await reply.header('content-length', meta.size).send(body);
  }
}
