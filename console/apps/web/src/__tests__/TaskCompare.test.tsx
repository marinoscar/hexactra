// Compare now (E62.12, #1407) in the task's Agent section: shown only while the decision model is available; disabled with the reason until
// "Safe to run twice" (next to it) is on; starts a paired comparison through its own route; shows the pair's status (first running,
// second queued) and stops the pair.
import { configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';
import { describe, expect, it, vi } from 'vitest';

import { comparisonStatusText, type Comparison } from '../decisionModel/api';
import { DecisionModelStatusProvider } from '../decisionModel/DecisionModelStatusProvider';
import { TaskAgentModeControl } from '../decisionModel/TaskAgentModeControl';
import { TASK_ID } from './taskFixtures';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const MODE = { taskId: TASK_ID, safeToRunTwice: false, policy: { id: 'builtin:balanced', name: 'Balanced' }, effective: { mode: 'compare', source: 'policy' } };
const PAIR: Comparison = {
  id: 'c0000000-0000-4000-8000-000000000001',
  taskId: TASK_ID,
  kind: 'paired',
  order: 'standard_first',
  status: 'first_running',
  stopReason: null,
  first: { runId: 'r0000000-0000-4000-8000-000000000001', mode: 'standard', status: 'running' },
  second: { runId: 'r0000000-0000-4000-8000-000000000002', mode: 'decision_model', status: null },
  createdAt: '2026-12-06T10:00:00Z',
  updatedAt: '2026-12-06T10:00:00Z',
};

function renderCompare(opts: { mode?: Record<string, unknown>; comparisons?: Comparison[]; permissions?: string[] } = {}) {
  let current: Record<string, unknown> = { ...MODE, ...opts.mode };
  let pairs = opts.comparisons ?? [];
  const host = createTestPlatformHost({
    permissions: opts.permissions ?? ['tasks:read', 'tasks:write', 'runs:write', 'user_settings:read'],
    responses: {
      'GET /me/decision-model': { adminEnabled: true, available: true, enabled: true, defaultMode: 'standard' },
      [`GET /tasks/${TASK_ID}/decision-model`]: () => current,
      [`PUT /tasks/${TASK_ID}/decision-model`]: (r: TestApiRequest) => (current = { ...current, ...(r.body as object) }),
      [`GET /tasks/${TASK_ID}/decision-model/comparisons`]: () => ({ items: pairs }),
      [`POST /tasks/${TASK_ID}/decision-model/compare`]: () => {
        pairs = [PAIR];
        return PAIR;
      },
      [`POST /decision-model/comparisons/${PAIR.id}/stop`]: () => ({ ...PAIR, status: 'stopped', stopReason: 'owner_stopped', first: { ...PAIR.first, status: 'cancelled' } }),
    },
  });
  render(
    <PlatformHostProvider host={host}>
      <MemoryRouter>
        <DecisionModelStatusProvider>
          <TaskAgentModeControl taskId={TASK_ID} />
        </DecisionModelStatusProvider>
      </MemoryRouter>
    </PlatformHostProvider>,
  );
  return host;
}

describe('Compare now (E62.12)', () => {
  it('is disabled with the reason until "Safe to run twice" is on; the toggle sits next to it and saves on its own', async () => {
    const host = renderCompare();
    const button = await screen.findByTestId('task-compare-now');
    expect(button).toBeDisabled();
    expect(screen.getByTestId('task-compare-why')).toHaveTextContent('Turn on "Safe to run twice" first');
    fireEvent.click(screen.getByRole('switch', { name: 'Safe to run twice' }));
    await waitFor(() => expect(screen.getByTestId('task-compare-now')).toBeEnabled());
    expect(screen.queryByTestId('task-compare-why')).toBeNull();
    expect(host.requests.filter((r) => r.method === 'PUT').map((r) => r.body)).toEqual([{ safeToRunTwice: true }]);
  });

  it('starts a pair and shows its status: the first running, the second queued; Stop stops the pair', async () => {
    const host = renderCompare({ mode: { safeToRunTwice: true } });
    fireEvent.click(await screen.findByTestId('task-compare-now'));
    await waitFor(() => expect(screen.getByTestId('task-compare-status')).toHaveTextContent('First run (Standard) running; second run (Decision model) queued'));
    expect(host.requests.some((r) => r.method === 'POST' && r.path === `/tasks/${TASK_ID}/decision-model/compare`)).toBe(true);
    expect(screen.getByRole('link', { name: 'First run' })).toHaveAttribute('href', `/runs/${PAIR.first.runId}`);
    expect(screen.queryByRole('link', { name: 'Second run' })).toBeNull();
    // A live pair: the button waits for it to end.
    expect(screen.getByTestId('task-compare-now')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(screen.getByTestId('task-compare-status')).toHaveTextContent('Stopped'));
    expect(screen.getByTestId('task-compare-now')).toBeEnabled();
  });

  it('shows the last pair when the page opens', async () => {
    renderCompare({ mode: { safeToRunTwice: true }, comparisons: [{ ...PAIR, status: 'done', first: { ...PAIR.first, status: 'succeeded' }, second: { ...PAIR.second, status: 'succeeded' } }] });
    expect(await screen.findByTestId('task-compare-status')).toHaveTextContent('Both runs ended (Standard first, then Decision model)');
    expect(screen.getByRole('link', { name: 'Second run' })).toBeInTheDocument();
  });

  it('is not shown while the decision model is not available (no key)', async () => {
    const host = renderCompare({ mode: { effective: { mode: 'standard', source: 'forced_standard', reason: 'no_key' } } });
    expect(await screen.findByTestId('task-agent-mode')).toBeInTheDocument();
    expect(screen.queryByTestId('task-compare')).toBeNull();
    expect(host.requests.some((r) => r.path.endsWith('/comparisons'))).toBe(false);
  });

  it('a viewer without runs:write cannot start one', async () => {
    renderCompare({ mode: { safeToRunTwice: true }, permissions: ['tasks:read', 'user_settings:read'] });
    expect(await screen.findByTestId('task-compare-now')).toBeDisabled();
  });

  it('words every status', () => {
    expect(comparisonStatusText({ ...PAIR, status: 'second_running' })).toBe('First run (Standard) ended; second run (Decision model) running');
    expect(comparisonStatusText({ ...PAIR, status: 'stopped', stopReason: 'unknown_outcome' })).toMatch(/may or may not have happened/);
    expect(comparisonStatusText({ ...PAIR, status: 'failed' })).toBe('A run of the comparison could not start');
  });
});
