// The HTTP error codes of the voice settings and diagnostics routes (E64.15, #1518). Registered next to the code that throws them
// (console `AGENTS.md`, "An error code is registered"). A message is ours, never a provider's.
import { HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { registerErrorCode } from '@marinoscar/platform-api/core';

registerErrorCode({ code: 'VOICE_PROVIDER_UNKNOWN', status: 404, description: 'No voice provider of that kind and id is installed on this console.' });
registerErrorCode({
  code: 'VOICE_COMBINATION_INVALID',
  status: 422,
  description: 'The telephony, voice model and call engine providers chosen do not work together (they are not one of the valid combinations), or voice was switched on without a valid combination.',
});
registerErrorCode({ code: 'VOICE_SETTING_INVALID', status: 422, description: "A provider's setting is not one it declares, or its value does not have the declared form. `details.field` names it." });
registerErrorCode({ code: 'VOICE_NUMBER_REFUSED', status: 422, description: 'The number to transfer calls to is not a United States number that may be dialled (an emergency, premium-rate or other country\'s number is refused). `details.problem` says why.' });
registerErrorCode({ code: 'VOICE_INSTRUCTIONS_SECRET', status: 422, description: 'The instructions for the phone agent look like they hold a secret (a password, a code, a token, a full card or account number). They are guidance: the agent never needs a secret in them.' });
registerErrorCode({ code: 'VOICE_NOT_SET_UP', status: 409, description: 'Phone calls are not set up on this console yet (the administrator has not switched voice on with a valid combination of providers), so the Phone switch cannot be turned on.' });

export const voiceProviderUnknown = () => new NotFoundException({ code: 'VOICE_PROVIDER_UNKNOWN', message: 'No such voice provider is installed.' });
export const voiceCombinationInvalid = () => new HttpException({ code: 'VOICE_COMBINATION_INVALID', message: 'These providers do not work together.' }, HttpStatus.UNPROCESSABLE_ENTITY);
export const voiceSettingInvalid = (field: string) => new HttpException({ code: 'VOICE_SETTING_INVALID', message: 'A provider setting is not valid.', details: { field } }, HttpStatus.UNPROCESSABLE_ENTITY);
export const voiceNumberRefused = (problem: string) => new HttpException({ code: 'VOICE_NUMBER_REFUSED', message: 'That number cannot be used to transfer calls.', details: { problem } }, HttpStatus.UNPROCESSABLE_ENTITY);
export const voiceInstructionsSecret = () =>
  new HttpException({ code: 'VOICE_INSTRUCTIONS_SECRET', message: 'The instructions look like they hold a secret. Leave passwords, codes and full numbers out: the agent asks you for those.' }, HttpStatus.UNPROCESSABLE_ENTITY);
export const voiceNotSetUp = () => new HttpException({ code: 'VOICE_NOT_SET_UP', message: 'Phone calls are not set up on this console yet.' }, HttpStatus.CONFLICT);
