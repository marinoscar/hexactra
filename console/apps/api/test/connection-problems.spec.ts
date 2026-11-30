// The one table of connection problems (E58.17, #1245): every code a Google or Microsoft connection, its provider app, a connection test
// or a capability call can return has a plain-language headline, a fix and an action; the notification of a broken connection and the
// text a run reads use the same words; seven capability checks failing for one reason are one problem.
import { CONNECTION_PROBLEMS, CONNECTION_PROBLEM_ACTIONS, connectionProblem, problemOfStages } from '@app/shared/connection-problems';

import { CAPABILITY_ERROR_CODES, CapabilityError } from '../src/connections/capabilities';
import { APP_CONFIG_CODES } from '../src/connections/connection-app-diagnostics.service';
import { CONNECTION_DIAGNOSTIC_CODES, RECONNECT_REASONS } from '../src/connections/connection-diagnostics.service';
import { GOOGLE_APIS, GOOGLE_APP_DIAGNOSTIC_CODES, GOOGLE_DIAGNOSTIC_CODES } from '../src/connections/google/google-diagnostics';
import { MICROSOFT_APP_DIAGNOSTIC_CODES, MICROSOFT_DIAGNOSTIC_CODES } from '../src/connections/microsoft/microsoft-diagnostics';
import { HEXACTRA_NOTIFICATIONS, CONNECTION_NEEDS_RECONNECT_EVENT } from '../src/platform/notifications/hexactra.notifications';
import { errorText, reconnectText } from '../src/runner/host/tools/connections/support';

const EVERY_CODE = [
  ...new Set([
    ...CONNECTION_DIAGNOSTIC_CODES,
    ...RECONNECT_REASONS,
    ...APP_CONFIG_CODES,
    ...Object.values(GOOGLE_APIS),
    ...GOOGLE_DIAGNOSTIC_CODES,
    ...GOOGLE_APP_DIAGNOSTIC_CODES,
    ...MICROSOFT_DIAGNOSTIC_CODES,
    ...MICROSOFT_APP_DIAGNOSTIC_CODES,
    ...CAPABILITY_ERROR_CODES,
    'CONSENT_SCREEN_TESTING_EXPIRY',
  ]),
];

describe('the connection problem table', () => {
  it('has a headline, a fix, a chip and an action for every code a connection can return', () => {
    const missing = EVERY_CODE.filter((c) => !CONNECTION_PROBLEMS[c]);
    expect(missing).toEqual([]);
  });

  it('is well formed: one sentence of what happened, a fix, a short chip and a closed action', () => {
    for (const [code, e] of Object.entries(CONNECTION_PROBLEMS)) {
      expect([code, CONNECTION_PROBLEM_ACTIONS.includes(e.action)]).toEqual([code, true]);
      expect([code, e.chip.length > 0 && e.chip.length <= 24]).toEqual([code, true]);
      expect([code, /\.$/.test(e.headline) && /\.$/.test(e.fix)]).toEqual([code, true]);
      for (const p of ['google', 'microsoft', 'mcp', undefined]) {
        const text = connectionProblem(code, { provider: p, admin: true }).text;
        expect([code, /[{}]/.test(text)]).toEqual([code, false]);
      }
    }
  });

  it('says it in plain words, with the provider, and the one button', () => {
    const p = connectionProblem('UNAUTHORIZED', { provider: 'google' });
    expect(p).toMatchObject({ chip: 'Sign-in rejected', action: 'reconnect', actionLabel: 'Reconnect' });
    expect(p.text).toBe("Google stopped accepting Hexactra's sign-in (it was revoked or expired). Press Reconnect and sign in again.");
    expect(p.note).toMatch(/Testing/);
    expect(connectionProblem('UNAUTHORIZED', { provider: 'microsoft' }).note).toBeNull();
    expect(connectionProblem('API_DISABLED', { provider: 'google', api: 'gmail.googleapis.com', admin: true }).text).toBe("The Gmail API is turned off in the administrator's Google Cloud project. Turn it on there, then press Test.");
    expect(connectionProblem('DRIVE_RECONNECT_FOR_FULL', { provider: 'google' })).toMatchObject({ chip: 'Needs your whole Drive', action: 'reconnect' });
  });

  it("tells someone who is not an administrator to ask theirs, with no button, for an administrator's fix", () => {
    expect(connectionProblem('APP_REFUSED', { provider: 'google', admin: true })).toMatchObject({ action: 'admin_settings', actionLabel: 'Open admin settings' });
    const owner = connectionProblem('APP_REFUSED', { provider: 'google' });
    expect(owner).toMatchObject({ action: 'none', fix: 'Ask your administrator to fix it.' });
    expect(owner.headline).toContain("Google refused Hexactra's app settings");
  });

  it('reads an unknown code as UNKNOWN', () => {
    expect(connectionProblem('Mailbox person.a@example.test not found').code).toBe('UNKNOWN');
  });
});

describe('one problem per report', () => {
  const cap = (c: string, code: string | null, status = 'fail', remedy: string | null = null) => ({ id: `capability:${c}`, status, code, remedy, ms: 1 });
  const caps = ['mail_read', 'mail_send', 'mail_modify', 'calendar_read', 'calendar_write', 'docs_read', 'docs_write'];

  it('groups seven capability checks that failed for the same reason', () => {
    const p = problemOfStages([{ id: 'sign_in', status: 'pass', code: null, remedy: null, ms: 1 }, ...caps.map((c) => cap(c, 'UNAUTHORIZED'))]);
    expect(p).toMatchObject({ code: 'UNAUTHORIZED', stageId: 'capability:mail_read', capabilityChecks: 7, capabilityFailures: 7, sameCause: true });
  });

  it('does not group different reasons, and prefers the precise remedy key', () => {
    const p = problemOfStages([cap('mail_read', 'API_DISABLED', 'fail', 'API_DISABLED_GMAIL'), cap('calendar_read', 'UNAUTHORIZED'), cap('docs_read', null, 'pass')]);
    expect(p).toMatchObject({ code: 'API_DISABLED_GMAIL', sameCause: false });
    expect(problemOfStages([cap('mail_read', null, 'pass')])).toBeNull();
  });
});

describe('the notification and the run say the same', () => {
  const headline = connectionProblem('TOKEN_REJECTED', { provider: 'google' }).text;

  it('the notification of a broken connection carries the headline', () => {
    const reg = HEXACTRA_NOTIFICATIONS.find((r) => r.event.key === CONNECTION_NEEDS_RECONNECT_EVENT)!;
    const n = reg.browserTemplate!({ connectionId: 'c1', provider: 'google', label: 'Work', reason: 'TOKEN_REJECTED' } as never);
    expect(n.title).toBe('Reconnect Work');
    expect(n.body).toBe(headline);
  });

  it('a run tells the owner the same headline', () => {
    expect(reconnectText('Work', 'TOKEN_REJECTED', 'google')).toContain(headline);
    expect(errorText(new CapabilityError('CONNECTION_NEEDS_RECONNECT', { reason: 'TOKEN_REJECTED' }), 'Work', 'google')).toContain(headline);
    expect(reconnectText('Work', 'NEEDS_RECONNECT', 'microsoft')).toContain("Microsoft no longer accepts this account's sign-in.");
  });
});
