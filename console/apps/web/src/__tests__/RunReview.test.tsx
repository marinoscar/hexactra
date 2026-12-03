// Runs → Weekly review (E59.7, #1298): the ranked findings with their fixes, the facts behind them, the week picker, "Compute now",
// the JSON export, and the empty and error states.
import { configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';

import { RunReviewPage } from '../pages/RunReviewPage';
import { weekLabel, type RunReview } from '../runReview/api';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const RUN = '3355d2c2-6988-4ce9-9c56-30bdf2471750';
const TASK = '00000000-0000-4000-8000-000000000004';
export function review(over: Partial<RunReview> = {}): RunReview {
  return {
    version: 1,
    weekStart: '2026-11-30',
    from: '2026-11-30T06:00:00.000Z',
    to: '2026-12-07T06:00:00.000Z',
    timeZone: 'America/Chicago',
    computedAt: '2026-12-07T14:00:00.000Z',
    overall: { runs: 7, finished: 7, succeeded: 5, failed: 1, cancelled: 1, successRate: 0.714, costUsd: 0.33 },
    failures: [{ taskId: TASK, task: 'ATT keep-alive', runs: 2, failed: 0, cancelled: 1, stopReasons: [{ reason: 'cancelled', runs: 1 }], exampleRuns: [RUN] }],
    signIn: [{ site: 'marriott.com', runs: 3, askedForLogin: 6, askedForCode: 0, codeByText: 0, noSavedLogin: 3, savedLoginRejected: 1, codeFailed: 3, slowAfterSignIn: 0, exampleRuns: [RUN] }],
    slowSteps: [{ runId: RUN, task: 'ATT keep-alive', seq: 21, tool: 'page_loading', ms: 182_000, summary: 'The page is still loading after 182 s (spinner).' }],
    time: { runs: 7, totalMs: 5_821_274, modelMs: 2_978_587, browserMs: 287_754, siteMs: 660_119, ownerMs: 1_606_813, otherMs: 288_001, modelUnmeasuredRuns: 0 },
    repeatedCards: [{ runId: RUN, task: 'Marriott - Keep Alive', kind: 'login', cards: 4 }],
    notifications: [{ runId: RUN, task: 'ATT keep-alive', seq: 47, channels: { browser: 'sent', push: 'failed' } }],
    recordings: [],
    healthChecks: [{ taskId: TASK, task: 'Marriott - Keep Alive', runId: RUN, problem: 'asked_login' }],
    runFindings: [{ code: 'loop', severity: 'warn', runs: 3 }],
    findings: [
      { code: 'sign_in_no_saved_login', title: 'marriott.com had no saved login for agents in 3 runs and asked you to sign in 6 times.', fix: 'Save a login for marriott.com in Secrets, with its address on marriott.com, and open it to agents.', link: '/settings/secrets', runs: 3, weight: 7.5, exampleRuns: [RUN] },
      { code: 'health_check_failed', title: 'The health check Marriott - Keep Alive failed 2 times (asked for the sign-in).', fix: 'Save or update the login it uses, then run it once and tick Keep me signed in.', link: `/tasks/${TASK}`, runs: 2, weight: 5, exampleRuns: [RUN] },
      { code: 'model_time', title: 'The model took 71% of the running time (50 min over 7 runs).', fix: 'Pick a faster model for the Standard tier in Agent policies.', link: '/settings/agent-policies', runs: 7, weight: 3.5, exampleRuns: [] },
      { code: 'repeated_cards', title: '1 run asked you the same thing more than once (up to 4 login cards in one run).', fix: 'Save the login (or update it) so the run signs in by itself.', link: `/runs/${RUN}`, runs: 1, weight: 2, exampleRuns: [RUN] },
    ],
    summary: 'A week with sign-in trouble on marriott.com.',
    ...over,
  };
}
const LIST = { reviews: [{ weekStart: '2026-11-30', computedAt: '2026-12-07T14:00:00.000Z', notifiedAt: '2026-12-07T14:00:01.000Z', runs: 7, findings: 4, top: 'x' }, { weekStart: '2026-11-23', computedAt: '2026-11-30T14:00:00.000Z', notifiedAt: null, runs: 2, findings: 0, top: null }] };

function renderPage(responses: Record<string, (r: TestApiRequest) => unknown>, url = '/runs/review') {
  const host = createTestPlatformHost({ permissions: ['runs:read'], responses: responses as never });
  render(
    <PlatformHostProvider host={host}>
      <MemoryRouter initialEntries={[url]}>
        <RunReviewPage />
      </MemoryRouter>
    </PlatformHostProvider>,
  );
  return host;
}

describe('Weekly review', () => {
  it('shows the ranked findings with their fixes, then the facts behind them', async () => {
    renderPage({ 'GET /runs/reviews': () => LIST, 'GET /runs/reviews/latest': () => review() });
    const findings = await screen.findAllByTestId('review-finding');
    expect(findings).toHaveLength(4);
    expect(findings[0]).toHaveTextContent('#1marriott.com had no saved login');
    expect(findings[0]).toHaveTextContent('Fix: Save a login for marriott.com');
    expect(within(findings[0]!).getByRole('link', { name: 'Fix it' })).toHaveAttribute('href', '/settings/secrets');
    expect(findings[3]).not.toHaveTextContent('#4');
    expect(screen.getByTestId('review-summary')).toHaveTextContent('sign-in trouble');
    expect(screen.getByTestId('review-overall')).toHaveTextContent('7 runs, 5 succeeded (71%)');
    expect(screen.getByTestId('review-time')).toHaveTextContent('Model 49.6 min (51%)');
    expect(screen.getByTestId('review-signin')).toHaveTextContent('marriott.com');
    expect(screen.getByTestId('review-slow')).toHaveTextContent('Page loading (step 21)');
    expect(screen.getByTestId('review-health')).toHaveTextContent('Asked for the sign-in');
    expect(screen.getByTestId('review-cards')).toHaveTextContent('4 login cards');
    expect(screen.getByTestId('review-notifications')).toHaveTextContent('push failed');
    expect(screen.getByTestId('review-recordings')).toHaveTextContent('Nothing this week.');
  });

  it('opens the week the link names, and switches weeks', async () => {
    const host = renderPage({ 'GET /runs/reviews': () => LIST, 'GET /runs/reviews/2026-11-30': () => review(), 'GET /runs/reviews/2026-11-23': () => review({ weekStart: '2026-11-23', findings: [], summary: null }) }, '/runs/review?week=2026-11-30');
    await screen.findAllByTestId('review-finding');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Week' }));
    fireEvent.click(await screen.findByRole('option', { name: `${weekLabel('2026-11-23')} · 2 runs` }));
    expect(await screen.findByText('Nothing needs your attention this week.')).toBeInTheDocument();
    expect(host.requests.some((r) => r.path === '/runs/reviews/2026-11-23')).toBe(true);
  });

  it('says when there is no review yet, and computes last week on request', async () => {
    let computed = false;
    const host = renderPage({
      'GET /runs/reviews': () => (computed ? LIST : { reviews: [] }),
      'GET /runs/reviews/latest': () => Promise.reject(Object.assign(new Error('nf'), { status: 404 })),
      'GET /runs/reviews/2026-11-30': () => review(),
      'POST /runs/reviews': () => {
        computed = true;
        return review();
      },
    });
    expect(await screen.findByText('No weekly review yet')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Compute now' })[0]!);
    expect(await screen.findAllByTestId('review-finding')).toHaveLength(4);
    expect(host.requests.some((r) => r.method === 'POST' && r.path === '/runs/reviews')).toBe(true);
  });

  it('shows an error with a retry', async () => {
    let fail = true;
    renderPage({
      'GET /runs/reviews': () => LIST,
      'GET /runs/reviews/latest': () => {
        if (fail) throw new Error('boom');
        return review();
      },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the review: boom');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findAllByTestId('review-finding')).toHaveLength(4);
  });

  it('exports the review as JSON', async () => {
    const host = renderPage({ 'GET /runs/reviews': () => LIST, 'GET /runs/reviews/latest': () => review(), 'GET /runs/reviews/2026-11-30/export': () => ({ type: 'hexactra.run-review', review: review(), datasets: { runs: { rows: [] }, findings: { rows: [] } } }) });
    await screen.findAllByTestId('review-finding');
    fireEvent.click(screen.getByRole('button', { name: 'Export JSON' }));
    await waitFor(() => expect(host.requests.some((r) => r.path === '/runs/reviews/2026-11-30/export')).toBe(true));
  });
});
