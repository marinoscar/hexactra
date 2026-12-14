// `/api/voice/admin` (E64.15, #1518): the deployment's voice settings, and the diagnostics of each provider and of the whole chain with
// the deployment's keys. A provider's key is set through the service credential routes (`PUT /api/service-credentials/admin/voice/
// <kind>_<id>`), never here, and no route returns one.
import { Body, Controller, Get, HttpCode, Inject, Optional, Param, Post, Put, Query, Res } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';

import { DIAGNOSE_RATE_LIMIT, rateLimited } from '../diagnostics/diagnostics.errors';
import { DiagnosticHistoryQueryDto, DiagnosticReportResponseDto } from '../diagnostics/diagnostics.schemas';
import { MCP_RATE_LIMITER, type McpRateLimiter } from '../mcp/mcp.rate-limit';
import type { VoiceProviderKind } from './voice.auth';
import type { VoiceProviderCommon } from './voice.provider';
import { UpdateVoiceAdminDto, VoiceAdminViewDto, voiceProviderParamsSchema } from './voice.schemas';
import { VOICE_CHAIN_TARGET, VoiceDiagnostics, voiceTargetId } from './voice-diagnostics.service';
import { voiceProviderUnknown } from './voice-settings.errors';
import { VoiceSettingsService } from './voice-settings.service';

const STAGES =
  "A provider's report runs its own stages with the deployment's key (Telnyx: `credential`, `network`, `number`). The chain's report runs `voice_on`, `call_engine`, `combination`, then each chosen provider's stages prefixed with its kind. READ CALLS ONLY: no call is placed and nothing changes at the provider. Codes, remedy keys, counts and timings only. At most 30 s; closing the request stops it.";

/** Stop is the request's abort: a client that goes away ends the remaining stages. */
export async function withStop<T>(reply: FastifyReply, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableFinished) stop.abort();
  };
  reply.raw.once('close', onClose);
  try {
    return await fn(stop.signal);
  } finally {
    reply.raw.off('close', onClose);
  }
}

/** The per-minute limit of the diagnose routes (the shared diagnostics limit). Without the limiter, no limit. */
export async function diagnoseLimit(limiter: McpRateLimiter | undefined, key: string): Promise<void> {
  if (!limiter) return;
  const v = await Promise.resolve(limiter.hit(key, DIAGNOSE_RATE_LIMIT, 60_000)).catch(() => ({ allowed: true, retryAfterS: 0 }));
  if (!v.allowed) throw rateLimited(v.retryAfterS);
}

@ApiTags('Voice')
@Controller('voice/admin')
export class VoiceAdminController {
  constructor(
    private readonly settings: VoiceSettingsService,
    private readonly diagnostics: VoiceDiagnostics,
    @Optional() @Inject(MCP_RATE_LIMITER) private readonly limiter?: McpRateLimiter,
  ) {}

  private provider(kind: string, id: string): { kind: VoiceProviderKind; provider: VoiceProviderCommon } {
    const parsed = voiceProviderParamsSchema.safeParse({ kind, id });
    const p = parsed.success ? this.settings.provider(parsed.data.kind, parsed.data.id) : null;
    if (!parsed.success || !p) throw voiceProviderUnknown();
    return { kind: parsed.data.kind, provider: p };
  }

  @Get()
  @ApiDataResponse(VoiceAdminViewDto)
  @Auth({ permissions: ['system_settings:read'] })
  @ApiOperation({
    summary: 'The voice settings of the deployment',
    description: "The deployment's switch, the chosen combination and every valid one, and each installed provider with its non-secret settings and cost estimate. Never a key.",
  })
  get() {
    return this.settings.adminView();
  }

  @Put()
  @ApiDataResponse(VoiceAdminViewDto)
  @ApiResponse({ status: 422, description: '`VOICE_COMBINATION_INVALID` (a combination that does not work together, or voice switched on without one), `VOICE_SETTING_INVALID` (`details.field`).' })
  @ApiResponse({ status: 404, description: '`VOICE_PROVIDER_UNKNOWN`: a provider this console does not have.' })
  @Auth({ permissions: ['system_settings:write'] })
  @ApiOperation({ summary: 'Change the voice settings', description: 'A field left out is kept; providers merge per id and per field; `null` or an empty string clears a provider setting. Audited (`voice.admin_settings_saved`, the names of the fields changed, never a value).' })
  put(@CurrentUser('id') adminId: string, @Body() body: UpdateVoiceAdminDto) {
    return this.settings.saveAdmin(adminId, body);
  }

  @Post('providers/:kind/:id/diagnose')
  @HttpCode(200)
  @ApiDataResponse(DiagnosticReportResponseDto)
  @ApiResponse({ status: 429, description: `\`DIAGNOSTICS_RATE_LIMITED\`: at most ${DIAGNOSE_RATE_LIMIT} a minute for one provider.` })
  @ApiResponse({ status: 404, description: '`VOICE_PROVIDER_UNKNOWN`' })
  @Auth({ permissions: ['system_settings:write'] })
  @ApiOperation({ summary: "Diagnose a voice provider with the deployment's key", description: `Stored with no owner (target \`voice\`, id \`<kind>_<id>\`; the last 20 are kept). ${STAGES}` })
  async diagnoseProvider(@CurrentUser('id') adminId: string, @Param('kind') kind: string, @Param('id') id: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const p = this.provider(kind, id);
    await diagnoseLimit(this.limiter, `diagnose:voice-admin:${adminId}:${p.kind}:${p.provider.id}`);
    return withStop(reply, (signal) => this.diagnostics.diagnoseProvider(adminId, p.kind, p.provider, { signal }));
  }

  @Get('providers/:kind/:id/diagnostics')
  @ApiDataResponse(DiagnosticReportResponseDto, { isArray: true })
  @ApiResponse({ status: 404, description: '`VOICE_PROVIDER_UNKNOWN`' })
  @Auth({ permissions: ['system_settings:read'] })
  @ApiOperation({ summary: "A voice provider's last deployment reports", description: 'Newest first: `limit` (default 5, at most 20).' })
  historyProvider(@Param('kind') kind: string, @Param('id') id: string, @Query() q: DiagnosticHistoryQueryDto) {
    const p = this.provider(kind, id);
    return this.diagnostics.historyForDeployment(voiceTargetId(p.kind, p.provider.id), q.limit);
  }

  @Post('diagnose')
  @HttpCode(200)
  @ApiDataResponse(DiagnosticReportResponseDto)
  @ApiResponse({ status: 429, description: `\`DIAGNOSTICS_RATE_LIMITED\`: at most ${DIAGNOSE_RATE_LIMIT} a minute.` })
  @Auth({ permissions: ['system_settings:write'] })
  @ApiOperation({ summary: "Diagnose the whole voice chain with the deployment's keys", description: `Stored with no owner (target \`voice\`, id \`chain\`). The switch only warns here, so the chain can be tested before voice is switched on. ${STAGES}` })
  async diagnoseChain(@CurrentUser('id') adminId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    await diagnoseLimit(this.limiter, `diagnose:voice-admin:${adminId}:chain`);
    return withStop(reply, (signal) => this.diagnostics.diagnoseChain({ kind: 'deployment', adminId }, 'admin', { signal }));
  }

  @Get('diagnostics')
  @ApiDataResponse(DiagnosticReportResponseDto, { isArray: true })
  @Auth({ permissions: ['system_settings:read'] })
  @ApiOperation({ summary: "The voice chain's last deployment reports", description: 'Newest first: `limit` (default 5, at most 20).' })
  historyChain(@Query() q: DiagnosticHistoryQueryDto) {
    return this.diagnostics.historyForDeployment(VOICE_CHAIN_TARGET, q.limit);
  }
}
