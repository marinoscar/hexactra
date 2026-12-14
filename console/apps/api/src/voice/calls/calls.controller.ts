// A run's calls on the run page (E64.6, #1509; the panel is E64.17): the calls and their masked call transcript. Owner only: every route
// reads the run through `forUser`, so another user's run, a missing run and a call of another run are all 404. The number is only its last
// 4 digits; the number's hash is never returned. No call audio here (E64.19).
import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, Query } from '@nestjs/common';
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

const runNotFound = () => new NotFoundException({ code: 'RUN_NOT_FOUND', message: 'Run not found' });
const callNotFound = () => new NotFoundException({ code: 'CALL_NOT_FOUND', message: 'Call not found' });

@ApiTags('Runs')
@Controller('runs')
export class RunCallsController {
  constructor(private readonly calls: CallsService) {}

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
