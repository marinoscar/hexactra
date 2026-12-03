import { Body, Controller, Get, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { PutTaskHealthDto, TaskHealthItemResponseDto, TaskHealthListResponseDto } from './task-health.schemas';
import { TaskHealthService } from './task-health.service';

/** Health checks (E59.2, #1293): a task's keep-alive runs double as health checks. The caller's own tasks only. */
@ApiTags('Tasks')
@Controller('tasks')
export class TaskHealthController {
  constructor(private readonly health: TaskHealthService) {}

  @Get('health')
  @ApiDataResponse(TaskHealthListResponseDto)
  @Auth({ permissions: ['tasks:read'] })
  @ApiOperation({
    summary: 'Health checks of your tasks',
    description:
      "Each task with whether its runs are health checks (your switch, else on for a task whose name or goal says keep-alive) and its last check: `ok` or `failed`, when, what broke and the one thing to do. `sites`: per site, signed in as of the last successful check. A failed check (a failure, a stall, a sign-in or code question, or a run over 3× its usual time) also sends the notification `tasks.health_check_failed`, once per run.",
  })
  list(@CurrentUser('id') userId: string) {
    return this.health.list(userId);
  }

  @Put(':id/health')
  @ApiDataResponse(TaskHealthItemResponseDto)
  @Auth({ permissions: ['tasks:write'] })
  @ApiOperation({ summary: "Turn a task's health check on or off", description: '`{ enabled: true | false }` sets the switch; `{ enabled: null }` goes back to the default rule. 404 `TASK_NOT_FOUND` for a task that is not yours.' })
  put(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: PutTaskHealthDto) {
    return this.health.set(userId, id, body.enabled);
  }
}
