import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req, Res } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser } from '@marinoscar/platform-api/identity';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { TaskImportResponseDto } from './task-transfer.responses';
import { TaskTransferService } from './task-transfer.service';

/** A file name from a task name: letters, digits, spaces, `-` and `_`, cut to 80 characters. */
export function exportFileName(name: string): string {
  const safe = name.replace(/[^\p{L}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'task';
  return `${safe}.hexactra-task.json`;
}

/** `GET /api/tasks/:id/export` and `POST /api/tasks/import` (#1257): a task as a JSON file, and a file as a new task. */
@ApiTags('Tasks')
@Controller('tasks')
export class TaskTransferController {
  constructor(private readonly transfer: TaskTransferService) {}

  @Get(':id/export')
  @ApiOperation({
    summary: 'Export a task as a JSON file',
    description:
      'A `hexactra.task` file (`formatVersion` 1), as an attachment: the task\'s name, goal, parameters (a saved value as a value, a memory by its label), outputs, allowed sites, run settings, policy (a built-in by its ref, your own by its name), schedules and deliveries (an account by provider and label). Never a secret, a sensitive value, a token, a webhook signing secret or an id of this console. 404 `TASK_NOT_FOUND` for a task that is not yours.',
  })
  @ApiProduces('application/json')
  @Auth({ permissions: ['tasks:read'] })
  async export(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Res() reply: FastifyReply): Promise<void> {
    const file = await this.transfer.exportTask(userId, id);
    await reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="${exportFileName(file.task.name).replace(/"/g, '')}"`)
      .header('cache-control', 'no-store')
      .send(JSON.stringify(file, null, 2));
  }

  @Post('import')
  @ApiOperation({
    summary: 'Import a task from a JSON file',
    description:
      'The body is the file a task export wrote. It always creates a new task (a taken name gets " (imported)"), checked like the task form; its schedules and deliveries are created switched off. An account, a memory or your own policy is matched by name; one that is not found here is left out, and `notes` says so. A webhook delivery gets a new signing secret, returned once in `deliveries`. 400 `TASK_FILE_INVALID` (with `details.path`) or `TASK_FILE_VERSION`; nothing is created then.',
  })
  @ApiBody({ schema: { type: 'object', description: 'A `hexactra.task` file.' } })
  @ApiDataResponse(TaskImportResponseDto, { status: 201 })
  @Auth({ permissions: ['tasks:write'] })
  async import(@CurrentUser('id') userId: string, @Body() body: unknown, @Req() req: FastifyRequest) {
    return this.transfer.importTask(userId, body, req);
  }
}
