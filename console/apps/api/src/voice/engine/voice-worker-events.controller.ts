// The voice worker's event route (E64.9, #1512): `POST /api/internal/voice-calls/v1/<call>/events`, how the worker delivers one
// call's events and asks, in order, each acknowledged (`VoiceWorkerLink`). Authenticated by the per-call token the console gave the
// worker for that call, and nothing else: a session, a personal access token and an OAuth token are refused like a wrong token.
// It is for the worker's network: nginx answers 404 for `/api/internal/` on the public side
// (`infra/nginx/app.d/locations/secrets-store-internal.conf`). It never logs a body; every answer is `Cache-Control: no-store`.
import { Body, Controller, Headers, HttpCode, Param, Post, Res } from '@nestjs/common';
import { Public } from '@marinoscar/platform-api/identity';
import { ApiExcludeController } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';

import { VOICE_WORKER_EVENTS_PATH, VoiceWorkerLink } from './voice-worker-link';

const CALL_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;

@ApiExcludeController()
@Controller(VOICE_WORKER_EVENTS_PATH)
@Public()
export class VoiceWorkerEventsController {
  constructor(private readonly link: VoiceWorkerLink) {}

  @Post(':callId/events')
  @HttpCode(200)
  events(@Param('callId') callId: string, @Headers('authorization') authorization: string | undefined, @Body() body: unknown, @Res() reply: FastifyReply): FastifyReply {
    const r = CALL_ID.test(callId) ? this.link.deliver(callId, authorization, body) : { status: 404, body: { code: 'not_found' } };
    return reply.status(r.status).header('cache-control', 'no-store').send(r.body);
  }
}
