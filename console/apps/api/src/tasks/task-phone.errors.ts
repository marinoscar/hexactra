import { registerErrorCode } from '@marinoscar/platform-api/core';

// The error codes of a task's phone fields (E64.16, #1519). The platform's filter passes a `code` through only when it is registered for the status.
registerErrorCode({
  code: 'INVALID_PHONE_NUMBER',
  status: 400,
  description:
    'A number in `allowedNumbers` cannot be called: not a United States number, an emergency or service number (911, 988, any N11) or a premium-rate number (1-900, 1-976). `details.issues` names each one (`path`, `problem`: `not_a_number`, `not_us`, `emergency` or `premium`).',
});
registerErrorCode({
  code: 'PHONE_INSTRUCTIONS_SECRET',
  status: 400,
  description: '`phoneInstructions` looks like Secret Material (a password, a code, a token, a full card, account, IBAN or Social Security number). The phone agent asks the owner for those instead.',
});
