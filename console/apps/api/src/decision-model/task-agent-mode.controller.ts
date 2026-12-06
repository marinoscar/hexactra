import { Body, Controller, Get, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentOrg, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { PutTaskAgentModeDto, TaskAgentModeResponseDto } from './task-agent-mode.schemas';
import { TaskAgentModeService } from './task-agent-mode.service';

/**
 * A task's agent mode (E62.8, #1403): its own route beside the task's, so no task route or response changes shape. The caller's own
 * tasks only (another user's is a 404 like a missing one). No MCP tool reads or changes it.
 */
@ApiTags('Decision model')
@Controller('tasks/:id/decision-model')
export class TaskAgentModeController {
  constructor(private readonly tasks: TaskAgentModeService) {}

  @Get()
  @ApiDataResponse(TaskAgentModeResponseDto)
  @Auth({ permissions: ['tasks:read'] })
  @ApiOperation({
    summary: "A task's agent mode",
    description: "The task's setting (`default`: Use my default, `decision_model`: On, `standard`: Off, `compare`), its Safe to run twice flag, and what its next run takes with where that comes from. Refused with `409 DECISION_MODEL_OFF` while your administrator's switch or your own is off.",
  })
  get(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.tasks.get(userId, orgId ?? null, id);
  }

  @Put()
  @ApiDataResponse(TaskAgentModeResponseDto)
  @Auth({ permissions: ['tasks:write'] })
  @ApiOperation({
    summary: "Set a task's agent mode",
    description: "The fields sent change; the others keep their value. Refused with `409 DECISION_MODEL_OFF` while your administrator's switch or your own is off. A mode never changes the task's sites, confirmation, budgets or models. Every change is audited (`decision_model.task_mode_changed`).",
  })
  put(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() body: PutTaskAgentModeDto) {
    return this.tasks.put(userId, orgId ?? null, id, body);
  }
}
