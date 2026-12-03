import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiDataResponse } from '@marinoscar/platform-api/core';
import { Auth, CurrentUser, authCredentialOf } from '@marinoscar/platform-api/identity';
import { ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import type { QuestionActor } from '../questions.service';
import { phoneAnswerSchema, registerPhoneSchema } from './phone-codes.contract';
import { PhoneCodesService, type PhoneAnswerView, type PhoneDeviceView } from './phone-codes.service';

class RegisterPhoneDto extends createZodDto(registerPhoneSchema) {}
class PhoneAnswerDto extends createZodDto(phoneAnswerSchema) {}

const phoneDeviceSchema = z.object({
  id: z.uuid(),
  label: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
class PhoneDeviceResponseDto extends createZodDto(phoneDeviceSchema) {}

const pendingPhoneCodeSchema = z.object({
  questionId: z.uuid(),
  site: z.string().describe('The registrable domain the browser was on when the run asked (read by the server from the browser)'),
  names: z.array(z.string()).describe('What a text message from that site is recognised by on the phone'),
  askedAt: z.string(),
});
class PendingPhoneCodeResponseDto extends createZodDto(pendingPhoneCodeSchema) {}

const phoneAnswerResponseSchema = z.object({ questionId: z.uuid(), site: z.string(), answered: z.literal(true) });
class PhoneAnswerResponseDto extends createZodDto(phoneAnswerResponseSchema) {}

/** The personal access token's id of the request, or null for any other credential (a browser session, an OAuth token, a node). */
function patOf(req: object | undefined): string | null {
  const c = authCredentialOf(req as never);
  return c?.kind === 'pat' ? c.tokenId : null;
}

/**
 * `/api/phone-codes` (E59.4, #1295): the Hexactra Android app answers a code question from a text message, with its owner's permission
 * (console docs/phone-codes.md). The app registers itself with the personal access token of its pairing; only that token lists the pending
 * code questions or answers one. The code is sent alone, bound to one question and its site; it is never stored, returned or logged.
 */
@ApiTags('Phone codes')
@Controller('phone-codes')
export class PhoneCodesController {
  constructor(private readonly phones: PhoneCodesService) {}

  /** The paired app turns "Let Hexactra read sign-in codes from text messages" on (its own token). */
  @Post('devices')
  @ApiDataResponse(PhoneDeviceResponseDto, { status: 201 })
  @Auth({ permissions: ['runs:write'] })
  register(@CurrentUser('id') userId: string, @Body() body: RegisterPhoneDto, @Req() req?: object): Promise<PhoneDeviceView> {
    return this.phones.register(userId, patOf(req), body.label);
  }

  /** The owner's phones that may answer codes from text messages (never a token). */
  @Get('devices')
  @ApiDataResponse(PhoneDeviceResponseDto, { isArray: true })
  @Auth({ permissions: ['runs:read'] })
  list(@CurrentUser('id') userId: string): Promise<PhoneDeviceView[]> {
    return this.phones.list(userId);
  }

  /** Turns a phone off (the app's "Turn off", or the owner anywhere): it answers nothing from now on. */
  @Delete('devices/:id')
  @HttpCode(204)
  @Auth({ permissions: ['runs:write'] })
  async remove(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.phones.remove(userId, id);
  }

  /** The code questions the phone may answer now: the site, its names and when it was asked. The paired app's token only. */
  @Get('pending')
  @ApiDataResponse(PendingPhoneCodeResponseDto, { isArray: true })
  @Auth({ permissions: ['runs:read'] })
  pending(@CurrentUser('id') userId: string, @Req() req?: object) {
    return this.phones.pending(userId, patOf(req));
  }

  /** Answers one code question with the code the phone took out of a text message from its site. The paired app's token only. */
  @Post('answers')
  @HttpCode(200)
  @ApiDataResponse(PhoneAnswerResponseDto)
  @Auth({ permissions: ['runs:write'] })
  answer(@CurrentUser() user: QuestionActor, @Body() body: PhoneAnswerDto, @Req() req?: object): Promise<PhoneAnswerView> {
    return this.phones.answer(user, patOf(req), body);
  }
}
