// A thrown error code reaches the caller only when it is registered (#1502): the platform's exception filter replaces an unregistered
// `code`, or one registered for another status, by the status default (`CONFLICT`, `NOT_FOUND`, ...). The MCP error table reads the next
// step by code, so a code it names must be registered; and no new unregistered code may be thrown.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { errorCodeRegistry } from '@marinoscar/platform-api/core';

// Loads every module, and with them every `registerErrorCode` call.
import '../src/app.module';
import { CONFLICT_NEXT_STEP, MACHINE_CODES, NOT_FOUND_BY_CODE } from '../src/mcp/mcp.errors';

const SRC = join(__dirname, '..', 'src');

/** The status of each Nest exception class a code is thrown with. */
const STATUS: Readonly<Record<string, number>> = {
  BadRequestException: 400,
  UnauthorizedException: 401,
  ForbiddenException: 403,
  NotFoundException: 404,
  ConflictException: 409,
  GoneException: 410,
  PreconditionFailedException: 412,
  PayloadTooLargeException: 413,
  UnprocessableEntityException: 422,
  InternalServerErrorException: 500,
  BadGatewayException: 502,
  ServiceUnavailableException: 503,
};

/**
 * Codes thrown today without a registration: the caller gets the status default instead. Found by #1502 and left to its follow-up; the
 * list only shrinks. Register a code (next to the code that throws it) and remove it here; never add one.
 */
const KNOWN_UNREGISTERED: readonly string[] = [
  'ACTION_EXPIRED',
  'CHANNEL_NOT_ALLOWED',
  'DESKTOP_BUSY',
  'DESKTOP_FORBIDDEN',
  'DESKTOP_RATE_LIMITED',
  'DESKTOP_UNAUTHORIZED',
  'DESKTOP_UNAVAILABLE',
  'FABRIC_CONFLICT',
  'FABRIC_INVALID',
  'FABRIC_NOT_FOUND',
  'FABRIC_UNAVAILABLE',
  'GOAL_NOT_SAVED',
  'GRANT_NOT_FOUND',
  'IMPROVEMENT_NOT_FOUND',
  'IMPROVEMENT_NOT_READY',
  'IMPROVEMENT_RUNNING',
  'INVALID_ANSWER',
  'INVALID_RUNS',
  'INVALID_TOKEN',
  'MEMORIES_UNAVAILABLE',
  'NOT_QUICK_ANSWERABLE',
  'NO_FINISHED_RUNS',
  'PASSKEY_NOT_FOUND',
  'RECORDING_LINK_INVALID',
  'RECORDING_NOT_FOUND',
  'RUNS_DELETE_FORBIDDEN',
  'RUN_REVIEW_NOT_FOUND',
  'SCAN_NEEDS_BROWSER',
  'SCREENSHOT_FAILED',
  'SCREENSHOT_NOT_FOUND',
  'SECRETS_STORE_OFF',
  'SECRET_NEEDS_BROWSER',
  'TAKEOVER_NOT_FOUND',
  'TASK_IMPROVER_OFF',
  'TOKEN_USED',
  'TOO_LATE_TO_SNOOZE',
  'VALIDATION_ERROR',
];

/**
 * Codes thrown with another status than the one they are registered for, so that throw reaches the caller as the status default. Found
 * by #1502 and left to its follow-up, as `<CODE> <status thrown>`. The list only shrinks.
 */
const KNOWN_STATUS_MISMATCH: readonly string[] = ['MAIL_TRIGGER_NOT_FOUND 400'];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : name.endsWith('.ts') ? [path] : [];
  });
}

/** Every `new <Xxx>Exception({ code: '<CODE>'` in the API's source: the code, its status and where. */
function thrown(): { code: string; status: number; file: string }[] {
  const out: { code: string; status: number; file: string }[] = [];
  for (const file of sources(SRC)) {
    for (const m of readFileSync(file, 'utf8').matchAll(/new (\w+Exception)\(\s*\{\s*code:\s*'([A-Z][A-Z0-9_]{2,})'/g)) {
      const status = STATUS[m[1]];
      if (status !== undefined) out.push({ code: m[2], status, file: relative(SRC, file) });
    }
  }
  return out;
}

const registeredFor = (code: string): number | undefined => errorCodeRegistry.get(code)?.status;

describe('error codes are registered (#1502)', () => {
  it('finds the thrown codes (the scan is not empty)', () => {
    expect(thrown().length).toBeGreaterThan(150);
  });

  it('every code the MCP error table reads is registered', () => {
    const named = [...Object.keys(CONFLICT_NEXT_STEP), ...Object.keys(NOT_FOUND_BY_CODE), ...MACHINE_CODES];
    expect(named.filter((code) => registeredFor(code) === undefined)).toEqual([]);
    // A not-found sentence is only read on a 404.
    expect(Object.keys(NOT_FOUND_BY_CODE).filter((code) => registeredFor(code) !== 404)).toEqual([]);
  });

  it('no code is thrown unregistered, or with another status than its registration, beyond the known list', () => {
    const lost = thrown().filter((t) => registeredFor(t.code) !== t.status && !KNOWN_UNREGISTERED.includes(t.code) && !KNOWN_STATUS_MISMATCH.includes(`${t.code} ${t.status}`));
    expect(lost.map((t) => `${t.code} (${t.status}) in ${t.file}`)).toEqual([]);
  });

  it('the known list holds only codes that are still thrown and still unregistered', () => {
    const codes = new Set(thrown().map((t) => t.code));
    expect(KNOWN_UNREGISTERED.filter((code) => !codes.has(code))).toEqual([]);
    expect(KNOWN_UNREGISTERED.filter((code) => registeredFor(code) !== undefined)).toEqual([]);
    const mismatched = new Set(thrown().filter((t) => registeredFor(t.code) !== undefined && registeredFor(t.code) !== t.status).map((t) => `${t.code} ${t.status}`));
    expect(KNOWN_STATUS_MISMATCH.filter((entry) => !mismatched.has(entry))).toEqual([]);
  });
});
