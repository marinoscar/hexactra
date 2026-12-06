import { Body, Controller, Get, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentOrg, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { PutTaskAgentModeDto, TaskAgentModeResponseDto } from './task-agent-mode.schemas';
import { TaskAgentModeService } from './task-agent-mode.service';

/**
 * A task's decision-model settings (E62.8, #1403): its own route beside the task's, so no task route or response changes shape. The
 * caller's own tasks only (another user's is a 404 like a missing one). No MCP tool reads or changes it. Since E62.16 (#1452) the task has
 * no agent mode: the route keeps Safe to run twice and says what the next run takes from the task's policy.
 */
@ApiTags('Decision model')
@Controller('tasks/:id/decision-model')
export class TaskAgentModeController {
  constructor(private readonly tasks: TaskAgentModeService) {}

  @Get()
  @ApiDataResponse(TaskAgentModeResponseDto)
  @Auth({ permissions: ['tasks:read'] })
  @ApiOperation({
    summary: "A task's decision model settings",
    description: "The task's Safe to run twice flag, the policy its next run uses, and what that run takes with where that comes from (the policy's setting, your default, or Standard forced by a switch). A task has no agent mode of its own: set the policy's (`PUT /api/agent-policies/{id}/decision-model`). Refused with `409 DECISION_MODEL_OFF` while your administrator's switch or your own is off.",
  })
  get(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.tasks.get(userId, orgId ?? null, id);
  }

  @Put()
  @ApiDataResponse(TaskAgentModeResponseDto)
  @Auth({ permissions: ['tasks:write'] })
  @ApiOperation({
    summary: "Set a task's Safe to run twice",
    description: "`safeToRunTwice` only (an `agentMode` is refused: the mode is the policy's). Refused with `409 DECISION_MODEL_OFF` while your administrator's switch or your own is off. Every change is audited (`decision_model.task_settings_changed`).",
  })
  put(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() body: PutTaskAgentModeDto) {
    return this.tasks.put(userId, orgId ?? null, id, body);
  }
}
