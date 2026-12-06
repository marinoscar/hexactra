import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ComparisonReportResponseDto, TaskModesQueryDto, TaskModesResponseDto } from './comparison-report.schemas';
import { ComparisonReportService } from './comparison-report.service';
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
  constructor(
    private readonly comparisons: ComparisonService,
    private readonly reports: ComparisonReportService,
  ) {}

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

  @Get('decision-model/comparisons/:id/report')
  @ApiDataResponse(ComparisonReportResponseDto)
  @Auth({ permissions: ['runs:read'] })
  @ApiOperation({
    summary: "A comparison's report",
    description:
      "Both runs side by side (E62.13): outcome, stop reason and whether the task outputs are equal (values never returned); working and model time; model calls, tokens and cost, with the decision model's cost from `dm_run_usage` as an estimate; steps and who decided each (`llm`, `decision_model`, `procedure`); hand-backs by reason; stalls, escalations, questions to you, takeovers and findings; and the two timelines with each step's decider (summaries masked like the trace). Every number is computed from the run rows, never from the model's words. Your own comparisons only (404 `COMPARISON_NOT_FOUND`).",
  })
  report(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.reports.report(userId, id);
  }

  @Get('tasks/:id/decision-model/modes')
  @ApiDataResponse(TaskModesResponseDto)
  @Auth({ permissions: ['tasks:read', 'runs:read'] })
  @ApiOperation({
    summary: "A task's runs per agent mode",
    description:
      "Each measure per mode over the task's newest finished runs (E62.13; `last`, 2 to 200, default 50; benchmark runs left out): the success rate with its Wilson 95% interval, and the median with its spread (25th to 75th percentile) of working time, model time, model calls, tokens, cost, the decision model's estimated cost, steps, stalls, escalations, questions and takeovers. The decision model's change against Standard is read by the benchmark's rule: `within_noise` when the two intervals overlap (or a side has fewer than 2 runs), else `better` or `worse`; `same` for no change. A run with no decision-model record ran Standard. 404 `TASK_NOT_FOUND` for a task that is not yours.",
  })
  modes(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Query() q: TaskModesQueryDto) {
    return this.reports.modes(userId, id, q.last ?? 50);
  }
}
