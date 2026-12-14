// The Overview page was removed (E63.2, #1495). What only it showed is on pages the owner opens daily: an account that must be
// connected again on Runs and Inbox, the next scheduled runs on Runs ("Scheduled next"), and a failed health check on Tasks.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, waitFor, within } from '@testing-library/react';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost } from '@marinoscar/platform-web/testing';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { Connection } from '../connections/api';
import { NAVIGATION } from '../config/navigation';
import { InboxPage } from '../pages/InboxPage';
import { RunsPage } from '../pages/RunsPage';
import { ConfirmProvider } from '../ui';

const BROKEN: Connection = { id: 'c1', provider: 'google', label: 'Work', accountEmail: 'person.a@example.test', accountName: null, capabilities: ['mail_read'], granted: ['mail_read'], defaultFor: [], status: 'needs_reconnect', statusReason: 'GRANT_REVOKED', connectedAt: '2026-11-18T10:00:00.000Z', lastUsedAt: null, lastRefreshAt: null };
const COUNTS = { total: 0, live: 0, byStatus: { queued: 0, running: 0, waiting_human: 0, paused: 0, succeeded: 0, failed: 0, cancelled: 0 }, costUsd: null, costKnown: true };
// A fixed local midday (#1587): three hours ahead stays on the same day, so the label is "in 3 h" at any time the suite runs
// (late in the evening it would cross midnight and read "Tomorrow 00:22"). Only Date is faked; timers stay real.
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date(2026, 11, 14, 12, 0, 0));
afterAll(() => vi.useRealTimers());
const NEXT = new Date(Date.now() + 3 * 3600_000).toISOString();
const SUMMARY = { needsYou: null, liveRuns: null, recentRuns: null, week: null, fleet: null, counts: { tasks: 1, runs: 0 }, upcoming: { items: [{ scheduleId: 's1', taskId: 't1', taskName: 'Morning report', description: 'Every day at 07:00', nextRunAt: NEXT }], pausedCount: 0, failingCount: 0 } };

function mount(page: React.ReactNode, permissions: string[], responses: Record<string, unknown>) {
  const host = createTestPlatformHost({ permissions, responses: { 'GET /runs/counts': COUNTS, 'GET /runs': { items: [], nextCursor: null }, 'GET /tasks': [], 'GET /inbox': [], ...responses } });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter>{page}</MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}

describe('the Overview page is gone (E63.2)', () => {
  it('is not a destination, and /overview and a viewer without chat land on Runs', () => {
    expect(NAVIGATION.destinations.map((d) => d.key)).not.toContain('overview');
    const app = readFileSync(join(__dirname, '..', 'App.tsx'), 'utf8');
    expect(app).toMatch(/<Route path="overview" element=\{<Navigate to="\/runs" replace \/>\} \/>/);
    expect(app).toMatch(/permission="chat:read" fallback=\{<Navigate to="\/runs" replace \/>\}/);
    expect(app).not.toMatch(/OverviewPage/);
  });
});

describe('Runs shows what the Overview showed', () => {
  it('warns about an account that must be connected again, and lists the next scheduled runs', async () => {
    mount(<RunsPage />, ['runs:read', 'tasks:read', 'connections:read'], { 'GET /connections': [BROKEN], 'GET /home/summary': SUMMARY });
    const warning = await screen.findByTestId('home-needs-reconnect');
    expect(warning).toHaveTextContent('Work needs to be connected again.');
    expect(within(warning).getByRole('link', { name: 'Reconnect' })).toHaveAttribute('href', '/settings/connections');
    const next = await screen.findByTestId('runs-scheduled-next');
    expect(within(next).getByRole('link', { name: 'Morning report' })).toHaveAttribute('href', '/tasks/t1');
    expect(next).toHaveTextContent(/in 3 h/);
  });

  it('shows neither while nothing is broken or scheduled, or the viewer may not read them', async () => {
    const host = mount(<RunsPage />, ['runs:read'], { 'GET /connections': [BROKEN], 'GET /home/summary': SUMMARY });
    await waitFor(() => expect(host.requests.some((r) => r.path.startsWith('/runs'))).toBe(true));
    expect(screen.queryByTestId('home-needs-reconnect')).toBeNull();
    expect(screen.queryByTestId('runs-scheduled-next')).toBeNull();
    expect(host.requests.some((r) => r.path === '/home/summary' || r.path === '/connections')).toBe(false);
  });
});

describe('Inbox shows an account that must be connected again', () => {
  it('above the questions', async () => {
    mount(<InboxPage />, ['runs:read', 'connections:read'], { 'GET /connections': [BROKEN] });
    expect(await screen.findByTestId('home-needs-reconnect')).toHaveTextContent('Work needs to be connected again.');
  });
});
