import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentOrg, CurrentUser } from '@marinoscar/platform-api/identity';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { DecisionModelAdminService } from './decision-model-admin.service';
import { DecisionModelMeService } from './decision-model-me.service';
import { DecisionModelAdminResponseDto, DecisionModelMeResponseDto, DecisionModelTestBodyDto, DecisionModelTestResponseDto, PutDecisionModelAdminDto, PutDecisionModelMeDto } from './decision-model.schemas';

/** The administrator's decision model settings (E62.15, #1412): the system settings' `decisionModel` namespace, and the Test button. */
@ApiTags('Decision model')
@Controller('admin/decision-model')
export class DecisionModelAdminController {
  constructor(private readonly admin: DecisionModelAdminService) {}

  @Get()
  @ApiDataResponse(DecisionModelAdminResponseDto)
  @Auth({ permissions: ['system_settings:read'] })
  @ApiOperation({ summary: 'The decision model deployment settings', description: 'Whether the decision model (experimental) is allowed on this deployment, its backend and model (the system setting `decisionModel`), whether the backend has a key (never the key), and the backends this build has.' })
  get(@CurrentOrg() orgId: string | undefined) {
    return this.admin.get(orgId ?? null);
  }

  @Put()
  @ApiDataResponse(DecisionModelAdminResponseDto)
  @Auth({ permissions: ['system_settings:write'] })
  @ApiOperation({
    summary: 'Change the decision model deployment settings',
    description: 'The fields sent change; the others keep their value. A backend sent alone takes its default model. Turning it on needs a key for the backend (409 DECISION_MODEL_NO_KEY); an unknown backend or model is 400 DECISION_BACKEND_UNKNOWN or DECISION_MODEL_UNKNOWN. Turning it off is a kill switch: runs in progress hand their next round to the LLM, and users\' and tasks\' choices are kept. Every change is audited.',
  })
  put(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined, @Body() body: PutDecisionModelAdminDto) {
    return this.admin.put(userId, orgId ?? null, body);
  }

  @Post('test')
  @HttpCode(200)
  @ApiDataResponse(DecisionModelTestResponseDto)
  @Auth({ permissions: ['system_settings:write'] })
  @ApiOperation({ summary: 'Test the decision backend', description: 'Sends one synthetic question (no owner data) to the backend and model given, or the saved ones, and answers pass or fail, a closed code and the latency. Never content, a provider message or a key.' })
  test(@CurrentOrg() orgId: string | undefined, @Body() body: DecisionModelTestBodyDto) {
    return this.admin.test(orgId ?? null, body);
  }
}

/** A user's own decision model settings (E62.15, #1412): `user_settings.value.decisionModel`. */
@ApiTags('Decision model')
@Controller('me/decision-model')
export class DecisionModelMeController {
  constructor(private readonly me: DecisionModelMeService) {}

  @Get()
  @ApiDataResponse(DecisionModelMeResponseDto)
  @Auth({ permissions: ['user_settings:read'] })
  @ApiOperation({ summary: 'Your decision model settings', description: "Your administrator's switch, whether the decision model is available, your own switch (off by default) and your default way of running (Standard by default)." })
  get(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined) {
    return this.me.get(userId, orgId ?? null);
  }

  @Put()
  @ApiDataResponse(DecisionModelMeResponseDto)
  @Auth({ permissions: ['user_settings:write'] })
  @ApiOperation({ summary: 'Change your decision model settings', description: "The fields sent change; the others keep their value. Refused with 409 DECISION_MODEL_OFF while your administrator's switch is off. Turning yours off makes all your runs Standard and keeps your policies' choices." })
  put(@CurrentUser('id') userId: string, @CurrentOrg() orgId: string | undefined, @Body() body: PutDecisionModelMeDto) {
    return this.me.put(userId, orgId ?? null, body);
  }
}
