import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ComparisonService } from './comparison.service';
import { CompareNowDto, ComparisonListResponseDto, ComparisonResponseDto, compareNowSchema } from './task-agent-mode.schemas';

interface Principal {
  id: string;
  activeOrgId?: string | null;
}

/**
 * Comparing the two agent modes on a task (E62.12, #1407): Compare now (a paired comparison) and the comparisons of a task. The caller's
 * own tasks and comparisons only (another user's is a 404 like a missing one). No MCP tool starts, reads or stops one.
 */
@ApiTags('Decision model')
@Controller()
export class ComparisonsController {
  constructor(private readonly comparisons: ComparisonService) {}

  @Post('tasks/:id/decision-model/compare')
  @ApiDataResponse(ComparisonResponseDto, { status: 201 })
  @Auth({ permissions: ['runs:write'] })
  @ApiBody({ type: CompareNowDto, required: false })
  @ApiOperation({
    summary: 'Compare now',
    description:
      "Runs the task twice, back to back, once with the decision model and once with today's agent: the second run is queued until the first ends, never at the same time, with the same values, node and profile. The order alternates between comparisons. Refused with `409 COMPARE_NOT_SAFE` unless the task's Safe to run twice is on, `409 COMPARISON_LIVE` while a comparison of the task runs, and `400 AGENT_MODE_UNAVAILABLE` while the decision model is off for you. In the second run every commit-class step (a send, a payment, an upload, an account write) asks you, and no saved approval covers it.",
  })
  compare(@CurrentUser() user: Principal, @Param('id', ParseUUIDPipe) id: string, @Req() req: object, @Body() rawBody?: unknown) {
    const parsed = compareNowSchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    return this.comparisons.compare(user, id, parsed.data, req);
  }

  @Get('tasks/:id/decision-model/comparisons')
  @ApiDataResponse(ComparisonListResponseDto)
  @Auth({ permissions: ['runs:read'] })
  @ApiOperation({ summary: "A task's comparisons", description: 'Paired (Compare now) and alternate (a task in Compare mode) comparisons of the task, newest first, at most 20.' })
  list(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.comparisons.listForTask(userId, id);
  }

  @Get('decision-model/comparisons/:id')
  @ApiDataResponse(ComparisonResponseDto)
  @Auth({ permissions: ['runs:read'] })
  @ApiOperation({ summary: 'A comparison', description: 'Its two runs (ids, modes and statuses) and its status: `first_running` means the second run is queued.' })
  get(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.comparisons.get(userId, id);
  }

  @Post('decision-model/comparisons/:id/stop')
  @HttpCode(200)
  @ApiDataResponse(ComparisonResponseDto)
  @Auth({ permissions: ['runs:write'] })
  @ApiOperation({ summary: 'Stop a comparison', description: 'Stops the pair: its live run is cancelled and no run of it starts any more. Stop on either run of a pair stops the pair too.' })
  stop(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.comparisons.stop(userId, id);
  }
}
