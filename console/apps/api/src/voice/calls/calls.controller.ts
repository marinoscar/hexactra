// A run's calls on the run page (E64.6, #1509; the panel is E64.17): the calls and their masked call transcript. Owner only: every route
// reads the run through `forUser`, so another user's run, a missing run and a call of another run are all 404. The number is only its last
// 4 digits; the number's hash is never returned. No call audio here (E64.19).
import { ConflictException, Controller, Get, Header, HttpCode, Logger, NotFoundException, Optional, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser } from '@marinoscar/platform-api/identity';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import '../../tasks/runs.errors';
import './calls.errors';
import { CALLS_PERMISSIONS } from './calls.permissions';
import { CallsService, TURNS_PAGE_MAX } from './calls.service';
import { CALL_OUTCOMES, CALL_SPEAKERS, CALL_STATUSES } from './calls.types';
import { JOIN_REFUSALS, LiveCalls, type JoinRefusal, type LiveCall } from './live-calls';

export const callViewSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  stepSeq: z.number().int().describe('The run step that placed the call'),
  toMasked: z.string().describe('The number called, only its last 4 digits: `(•••) •••-0199`'),
  language: z.string().describe('`en` or `es`'),
  status: z.enum(CALL_STATUSES),
  outcome: z.enum(CALL_OUTCOMES).nullable().describe('Null until the call ended. `unknown`: the call may or may not have gone through; the agent never redials it without the owner'),
  startedAt: z.string(),
  answeredAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  talkSeconds: z.number().int(),
  holdSeconds: z.number().int(),
  costUsd: z.number().describe("What the call cost in USD (also counted in the run's cost); a lower bound while costKnown is false"),
  costKnown: z.boolean(),
  telephonyProvider: z.string(),
  voiceModelProvider: z.string(),
  engineProvider: z.string(),
  voiceModel: z.string(),
  summary: z.string().nullable().describe('What the call achieved, masked'),
  reported: z.record(z.string(), z.string()).describe('What the agent reported, masked'),
  joinedByOwner: z.boolean().describe('The owner joined the call; nothing after that point is in the transcript'),
  recorded: z.boolean().describe('The owner switched recording on for the call'),
  turnCount: z.number().int(),
});
class CallListDto extends createZodDto(z.object({ items: z.array(callViewSchema) })) {}

export const turnViewSchema = z.object({
  seq: z.number().int(),
  speaker: z.enum(CALL_SPEAKERS).describe('agent, other (the other party), owner, or system (a point in the call)'),
  text: z.string().describe('Masked before it was stored: there is no unmasked turn'),
  masked: z.number().int().describe('How many sensitive values were masked in this turn'),
  at: z.string(),
});
class TurnPageDto extends createZodDto(z.object({ items: z.array(turnViewSchema), hasMore: z.boolean().describe('More turns follow: ask again with `after` = the last seq') })) {}

const turnsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0).describe('Only turns after this seq (0: from the start)'),
  limit: z.coerce.number().int().min(1).max(TURNS_PAGE_MAX).default(TURNS_PAGE_MAX),
});
class TurnsQueryDto extends createZodDto(turnsQuerySchema) {}

export const joinStateSchema = z.object({
  available: z.boolean().describe('Join is offered now'),
  reason: z.enum(JOIN_REFUSALS).nullable().describe('Why not, when it is not: `CALL_NO_TRANSFER_NUMBER` (set one in Settings → Phone), `CALL_TRANSFER_UNAVAILABLE` (the call engine cannot transfer a call), `CALL_ALREADY_JOINED`, …'),
  joining: z.boolean().describe("The owner's phone is ringing"),
  joined: z.boolean().describe('The owner answered: the call is his'),
  to: z.string().nullable().describe("The owner's transfer number, only its last 4 digits (`(•••) •••-1234`); null when none is set"),
});
export const liveCallSchema = z.object({
  live: z.boolean().describe('The call is under way (in this server)'),
  join: joinStateSchema.nullable().describe('Null when the call is not live'),
  listen: z.boolean().describe('Listen in is offered (E64.13): the engine can, the call is live and the owner has not joined it'),
});
class LiveCallDto extends createZodDto(liveCallSchema) {}
export const listenAccessSchema = z.object({
  url: z.string().describe("The call engine's media server, as the browser connects to it (`wss://…`)"),
  token: z.string().describe('A listen-only access to this call: it can hear, it cannot speak. Connect within 2 minutes; it stops working when the call ends or the owner joins it. Keep it nowhere'),
  expiresAt: z.string().describe('Connect before this'),
});
class ListenAccessDto extends createZodDto(listenAccessSchema) {}
class JoinStartedDto extends createZodDto(z.object({ status: z.literal('transferring').describe("The owner's phone rings; the call's events say how it went") })) {}

const JOIN_MESSAGES: Record<JoinRefusal, string> = {
  CALL_NOT_LIVE: 'The call is not under way.',
  CALL_NO_TRANSFER_NUMBER: 'No number to transfer calls to is set. Add one in Settings → Phone.',
  CALL_TRANSFER_UNAVAILABLE: 'The call could not be transferred. It goes on with the agent.',
  CALL_ALREADY_JOINED: 'You already joined this call.',
};

const runNotFound = () => new NotFoundException({ code: 'RUN_NOT_FOUND', message: 'Run not found' });
const callNotFound = () => new NotFoundException({ code: 'CALL_NOT_FOUND', message: 'Call not found' });

@ApiTags('Runs')
@Controller('runs')
export class RunCallsController {
  private readonly log = new Logger(RunCallsController.name);

  constructor(
    private readonly calls: CallsService,
    @Optional() private readonly live?: LiveCalls,
  ) {}

  /** The call when it is the caller's run's and under way here; 404 for another user's run or call, null when it is not live. */
  private async liveCall(userId: string, runId: string, callId: string): Promise<LiveCall | null> {
    const items = await this.calls.list(userId, runId);
    if (!items) throw runNotFound();
    const call = items.find((c) => c.id === callId);
    if (!call) throw callNotFound();
    if (call.endedAt) return null;
    return this.live?.get(userId, runId, callId) ?? null;
  }

  @Get(':id/calls/:callId/live')
  @Auth({ permissions: [CALLS_PERMISSIONS.CALLS_READ] })
  @ApiOperation({
    summary: 'What can be done with a call under way',
    description: "Owner only. Whether the call is live, whether Join is offered (and why not), and whether Listen in is. 404 `RUN_NOT_FOUND` or `CALL_NOT_FOUND`. Never a number or a link.",
  })
  @ApiDataResponse(LiveCallDto)
  async liveState(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Param('callId', ParseUUIDPipe) callId: string): Promise<z.infer<typeof liveCallSchema>> {
    const call = await this.liveCall(userId, id, callId);
    if (!call) return { live: false, join: null, listen: false };
    return { live: true, join: call.joinState(), listen: call.canListen() };
  }

  @Post(':id/calls/:callId/listen')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Auth({ permissions: [CALLS_PERMISSIONS.CALLS_READ] })
  @ApiOperation({
    summary: 'Listen in: hear a call under way without joining it',
    description:
      "Owner only (E64.13). A listen-only access to the call's audio: it can hear, it cannot speak, and the other party is not told anything changed. Connect within 2 minutes; it stops working when the call ends or the owner joins it. Nothing is recorded by listening. Each start is audited (`runs.call_listened`). 404 `RUN_NOT_FOUND` or `CALL_NOT_FOUND`; 409 `CALL_NOT_LIVE` or `CALL_LISTEN_UNAVAILABLE` (the call engine offers no Listen in, or the owner joined the call).",
  })
  @ApiDataResponse(ListenAccessDto)
  async listen(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Param('callId', ParseUUIDPipe) callId: string): Promise<z.infer<typeof listenAccessSchema>> {
    const call = await this.liveCall(userId, id, callId);
    if (!call) throw new ConflictException({ code: 'CALL_NOT_LIVE', message: JOIN_MESSAGES.CALL_NOT_LIVE });
    const access = call.canListen() ? await call.listenLink() : null;
    if (!access) throw new ConflictException({ code: 'CALL_LISTEN_UNAVAILABLE', message: 'Listen in is not available for this call.' });
    // Who, which call, when; never the access. An audit failure does not take the access back (as the recording's deletion).
    await this.calls.auditListen(userId, id, callId).catch((e: unknown) => this.log.warn(`a listen start could not be audited: ${e instanceof Error ? e.name : 'error'}`));
    return { url: access.url, token: access.token, expiresAt: access.expiresAt };
  }

  @Post(':id/calls/:callId/join')
  @HttpCode(200)
  @Auth({ permissions: [CALLS_PERMISSIONS.CALLS_CONTROL] })
  @ApiOperation({
    summary: "Join a call: transfer it to the owner's phone",
    description:
      "Owner only (E64.12). The agent tells the other party it is connecting them, the owner's transfer number (Settings → Phone) rings, and when the owner answers the agent leaves: nothing after that point is kept (a `system` turn marks it) and the call ends `transferred`. No answer in 30 seconds: the agent says the owner will call back and ends the call (`completed`, reported `follow_up`). 404 `RUN_NOT_FOUND` or `CALL_NOT_FOUND`; 409 `CALL_NOT_LIVE`, `CALL_NO_TRANSFER_NUMBER`, `CALL_TRANSFER_UNAVAILABLE` or `CALL_ALREADY_JOINED`.",
  })
  @ApiDataResponse(JoinStartedDto)
  async join(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Param('callId', ParseUUIDPipe) callId: string): Promise<{ status: 'transferring' }> {
    const call = await this.liveCall(userId, id, callId);
    const r = call ? await call.join() : ({ ok: false, code: 'CALL_NOT_LIVE' } as const);
    if (!r.ok) throw new ConflictException({ code: r.code, message: JOIN_MESSAGES[r.code] });
    return { status: 'transferring' };
  }

  @Get(':id/calls')
  @Auth({ permissions: [CALLS_PERMISSIONS.CALLS_READ] })
  @ApiOperation({ summary: "A run's phone calls", description: 'Owner only, oldest first. The number is masked to its last 4 digits. 404 `RUN_NOT_FOUND` for a run that is missing or not the caller\'s.' })
  @ApiDataResponse(CallListDto)
  async list(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string): Promise<{ items: z.infer<typeof callViewSchema>[] }> {
    const items = await this.calls.list(userId, id);
    if (!items) throw runNotFound();
    return { items };
  }

  @Get(':id/calls/:callId/turns')
  @Auth({ permissions: [CALLS_PERMISSIONS.CALLS_READ] })
  @ApiOperation({
    summary: "A call's transcript, masked",
    description: 'Owner only. The turns after `after`, in order, at most `limit` (500). Every turn was masked before it was stored. 404 `RUN_NOT_FOUND` or `CALL_NOT_FOUND`.',
  })
  @ApiDataResponse(TurnPageDto)
  async turns(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('callId', ParseUUIDPipe) callId: string,
    @Query() query: TurnsQueryDto,
  ): Promise<{ items: z.infer<typeof turnViewSchema>[]; hasMore: boolean }> {
    const q = turnsQuerySchema.parse(query);
    const page = await this.calls.turns(userId, id, callId, q.after, q.limit);
    if (page.found === 'run') throw runNotFound();
    if (page.found === 'call') throw callNotFound();
    return { items: page.items, hasMore: page.hasMore };
  }
}
