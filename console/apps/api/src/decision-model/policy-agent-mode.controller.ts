import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentOrg, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { PolicyAgentModeResponseDto, PutPolicyAgentModeDto } from './policy-agent-mode.schemas';
import { PolicyAgentModeService } from './policy-agent-mode.service';

/**
 * A policy's agent mode (E62.16, #1452): its own route beside the policy's, so no policy route or response changes shape. Any policy the
 * caller can use, built-ins included (it is the caller's own setting, not an edit of the policy); another user's policy is a 404 like a
 * missing one. No MCP tool reads or changes it.
 */
@ApiTags('Decision model')
@Controller('agent-policies/:id/decision-model')
export class PolicyAgentModeController {
  constructor(private readonly modes: PolicyAgentModeService) {}

  @Get()
  @ApiDataResponse(PolicyAgentModeResponseDto)
  @Auth({ permissions: ['agent_policies:read'] })
  @ApiOperation({
    summary: "A policy's agent mode",
    description:
      "Your setting for this policy (`default`: Use my default, `decision_model`: On, `standard`: Off, `compare`), and what a run under it takes with where that comes from. `id` is `builtin:<key>` or the id of one of your policies. A run's mode is: its own `agentMode`, else this setting of the policy the run resolved to, else your default. Refused with `409 DECISION_MODEL_OFF` while your administrator's switch or your own is off.",
  })
  get(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined, @Param('id') id: string) {
    return this.modes.get(userId, orgId ?? null, id);
  }

  @Put()
  @ApiDataResponse(PolicyAgentModeResponseDto)
  @Auth({ permissions: ['agent_policies:write'] })
  @ApiOperation({
    summary: "Set a policy's agent mode",
    description:
      "Your own setting: a built-in policy stays read-only, and the policy's spec, version and export do not change. Refused with `409 DECISION_MODEL_OFF` while your administrator's switch or your own is off. A mode never changes a run's sites, confirmation, budgets or models. Every change is audited (`decision_model.policy_mode_changed`).",
  })
  put(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined, @Param('id') id: string, @Body() body: PutPolicyAgentModeDto) {
    return this.modes.put(userId, orgId ?? null, id, body);
  }
}
