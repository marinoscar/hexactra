// `/api/voice` (E64.15, #1518): the owner's own phone settings (the Phone card of Accounts and tools) and the Test of their chain. A
// user only ever reads and writes their own; the organization is the caller's active one, never request input.
import { Body, Controller, Get, HttpCode, Inject, Optional, Post, Put, Query, Res } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentOrg, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';

import { DIAGNOSE_RATE_LIMIT } from '../diagnostics/diagnostics.errors';
import { DiagnosticHistoryQueryDto, DiagnosticReportResponseDto } from '../diagnostics/diagnostics.schemas';
import { MCP_RATE_LIMITER, type McpRateLimiter } from '../mcp/mcp.rate-limit';
import { diagnoseLimit, withStop } from './voice-admin.controller';
import { UpdateVoiceUserDto, VoiceUserViewDto } from './voice.schemas';
import { VoiceDiagnostics } from './voice-diagnostics.service';
import { VoiceSettingsService } from './voice-settings.service';

@ApiTags('Voice')
@Controller('voice')
export class VoiceController {
  constructor(
    private readonly settings: VoiceSettingsService,
    private readonly diagnostics: VoiceDiagnostics,
    @Optional() @Inject(MCP_RATE_LIMITER) private readonly limiter?: McpRateLimiter,
  ) {}

  @Get('settings')
  @ApiDataResponse(VoiceUserViewDto)
  @Auth({ permissions: ['connections:read'] })
  @ApiOperation({
    summary: 'Your phone settings',
    description: 'Whether your administrator set phone calls up (`available`: only then is the Phone card shown), whether the agent may place calls for you (`phoneOn`), your settings, and the shipped instructions per language.',
  })
  get(@CurrentUser('id') userId: string) {
    return this.settings.userView(userId);
  }

  @Put('settings')
  @ApiDataResponse(VoiceUserViewDto)
  @ApiResponse({ status: 409, description: '`VOICE_NOT_SET_UP`: the Phone switch cannot be turned on before your administrator sets phone calls up.' })
  @ApiResponse({ status: 422, description: '`VOICE_NUMBER_REFUSED` (`details.problem`: `not_a_number`, `not_us`, `emergency`, `premium`), `VOICE_INSTRUCTIONS_SECRET`, `VOICE_SETTING_INVALID` (the longest hold is longer than the longest call).' })
  @Auth({ permissions: ['connections:write'] })
  @ApiOperation({
    summary: 'Change your phone settings',
    description:
      'A field left out is kept. The transfer number is stored in the +1 form; instructions equal to the shipped text are stored as `null`. The instructions are guidance: they cannot change who is called or lift a safety rule, and they never enter a step, a span, a log or an export. Audited (`voice.settings_saved`, the names of the fields changed, never a value).',
  })
  put(@CurrentUser('id') userId: string, @Body() body: UpdateVoiceUserDto) {
    return this.settings.saveUser(userId, body);
  }

  @Post('diagnose')
  @HttpCode(200)
  @ApiDataResponse(DiagnosticReportResponseDto)
  @ApiResponse({ status: 429, description: `\`DIAGNOSTICS_RATE_LIMITED\`: at most ${DIAGNOSE_RATE_LIMIT} a minute.` })
  @Auth({ permissions: ['connections:write'] })
  @ApiOperation({
    summary: 'Test phone calls for you',
    description:
      'The chain with your effective keys, stored with you as its owner (target `voice`, id `chain`; the last 20 are kept): `voice_on`, `phone` (your switch), `call_engine`, `combination`, each chosen provider\'s own stages, `transfer_number`. READ CALLS ONLY: no call is placed. Codes, remedy keys, counts and timings only.',
  })
  async diagnose(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined, @Res({ passthrough: true }) reply: FastifyReply) {
    await diagnoseLimit(this.limiter, `diagnose:voice:${userId}`);
    return withStop(reply, (signal) => this.diagnostics.diagnoseChain({ kind: 'user', who: { userId, orgId: orgId ?? null } }, 'owner', { signal }));
  }

  @Get('diagnostics')
  @ApiDataResponse(DiagnosticReportResponseDto, { isArray: true })
  @Auth({ permissions: ['connections:read'] })
  @ApiOperation({ summary: 'Your last phone test reports', description: 'Newest first: `limit` (default 5, at most 20). Codes, remedy keys, counts and timings only.' })
  history(@CurrentUser('id') userId: string, @Query() q: DiagnosticHistoryQueryDto) {
    return this.diagnostics.historyForUser(userId, q.limit);
  }
}
