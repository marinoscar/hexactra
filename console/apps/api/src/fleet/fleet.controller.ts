import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { ApiTags } from '@nestjs/swagger';
import { Auth, CurrentUser } from '@marinoscar/platform-api/identity';

import { CreateEnrollmentDto, CreateProfileDto, DrainDto, ShowProfileDto, profileNameSchema, type FleetCommandResult, type FleetEnrollment, type FleetHost } from './fleet.schemas';
import { FleetSessionsService, type FleetSession } from './fleet-sessions.service';
import { FleetService } from './fleet.service';
import { FleetHostResponseDto } from '../openapi/console.responses';

/** A profile name from the path, validated like the fabric does. */
function profile(name: string): string {
  const parsed = profileNameSchema.safeParse(name);
  if (!parsed.success) throw new BadRequestException({ code: 'INVALID_PROFILE', message: parsed.error.issues[0]?.message ?? 'Invalid profile name' });
  return parsed.data;
}

/**
 * `/api/fleet`: the fabric's browser hosts and their profiles. Read with
 * `fleet:read`; every change needs `fleet:write`.
 */
@ApiTags('Fleet')
@Controller('fleet')
export class FleetController {
  constructor(
    private readonly fleet: FleetService,
    private readonly sessions: FleetSessionsService,
  ) {}

  /**
   * The browser sessions on the fabric (#1164), open ones only unless `all=true`: host, profile, times, the console run each belongs
   * to (its status when it is the caller's) and whether a finished run left it open (`stale`).
   */
  @Get('sessions')
  @Auth({ permissions: ['fleet:read'] })
  listSessions(@CurrentUser('id') userId: string, @Query('all') all?: string): Promise<FleetSession[]> {
    return this.sessions.list(userId, { all: all === 'true' });
  }

  /** Queues the sweep of the sessions finished runs left open now (it also runs every 10 minutes). */
  @Post('sessions/sweep')
  @HttpCode(200)
  @Auth({ permissions: ['fleet:write'] })
  sweepSessions(): Promise<{ queued: boolean }> {
    return this.sessions.sweep();
  }

  /** Ends one session. A live run's session of the caller is refused (`409 RUN_LIVE`) unless `force=true`. */
  @Delete('sessions/:id')
  @HttpCode(204)
  @Auth({ permissions: ['fleet:write'] })
  endSession(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string, @Query('force') force?: string): Promise<void> {
    return this.sessions.end(userId, id, { force: force === 'true' });
  }

  @Get('hosts')
  @ApiDataResponse(FleetHostResponseDto, { isArray: true })
  @Auth({ permissions: ['fleet:read'] })
  hosts(): Promise<FleetHost[]> {
    return this.fleet.hosts();
  }

  @Get('hosts/:id')
  @ApiDataResponse(FleetHostResponseDto)
  @Auth({ permissions: ['fleet:read'] })
  host(@Param('id', ParseUUIDPipe) id: string): Promise<FleetHost> {
    return this.fleet.host(id);
  }

  @Get('hosts/:id/commands')
  @Auth({ permissions: ['fleet:read'] })
  commands(@Param('id', ParseUUIDPipe) id: string): Promise<FleetCommandResult[]> {
    return this.fleet.commands(id);
  }

  /** A single-use enrollment token plus the agent command line (shown once). */
  @Post('enrollments')
  @Auth({ permissions: ['fleet:write'] })
  enroll(@Body() body: CreateEnrollmentDto): Promise<FleetEnrollment> {
    return this.fleet.enroll(body);
  }

  @Delete('hosts/:id')
  @HttpCode(204)
  @Auth({ permissions: ['fleet:write'] })
  revoke(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.fleet.revoke(id);
  }

  @Post('hosts/:id/drain')
  @HttpCode(200)
  @Auth({ permissions: ['fleet:write'] })
  drain(@Param('id', ParseUUIDPipe) id: string, @Body() body: DrainDto): Promise<FleetCommandResult> {
    return this.fleet.command(id, { type: 'drain', enabled: body.enabled });
  }

  @Post('hosts/:id/profiles')
  @Auth({ permissions: ['fleet:write'] })
  createProfile(@Param('id', ParseUUIDPipe) id: string, @Body() body: CreateProfileDto): Promise<FleetCommandResult> {
    return this.fleet.command(id, { type: 'create_profile', profile: body.name });
  }

  @Delete('hosts/:id/profiles/:name')
  @Auth({ permissions: ['fleet:write'] })
  deleteProfile(@Param('id', ParseUUIDPipe) id: string, @Param('name') name: string): Promise<FleetCommandResult> {
    return this.fleet.command(id, { type: 'delete_profile', profile: profile(name) });
  }

  /**
   * Starts the profile's browser on the host's desktop and opens a page in it
   * (default: the Google sign-in), so a person signs in through the remote
   * desktop (#340). Showing a signed-in browser needs `fleet:desktop`.
   */
  @Post('hosts/:id/profiles/:name/show')
  @HttpCode(200)
  @Auth({ permissions: ['fleet:desktop'] })
  show(@Param('id', ParseUUIDPipe) id: string, @Param('name') name: string, @Body() body: ShowProfileDto): Promise<FleetCommandResult> {
    return this.fleet.command(id, { type: 'show_profile', profile: profile(name), ...(body?.url ? { url: body.url } : {}) });
  }

  @Post('hosts/:id/profiles/:name/restart')
  @HttpCode(200)
  @Auth({ permissions: ['fleet:write'] })
  restart(@Param('id', ParseUUIDPipe) id: string, @Param('name') name: string): Promise<FleetCommandResult> {
    return this.fleet.command(id, { type: 'restart_browser', profile: profile(name) });
  }

  @Post('hosts/:id/profiles/:name/close')
  @HttpCode(200)
  @Auth({ permissions: ['fleet:write'] })
  close(@Param('id', ParseUUIDPipe) id: string, @Param('name') name: string): Promise<FleetCommandResult> {
    return this.fleet.command(id, { type: 'close_browser', profile: profile(name) });
  }
}
