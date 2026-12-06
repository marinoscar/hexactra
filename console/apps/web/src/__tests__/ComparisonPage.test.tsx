// The comparison view (E62.13, #1408): the Compare page (both runs side by side, the deciders on each step, the outputs, not found), the
// task's Modes tab (only while the decision model is available; the benchmark's readings; the comparisons linking to their page) and the
// link from Compare now's status to the Compare page.
import { configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestApiError, createTestPlatformHost } from '@marinoscar/platform-web/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../live', () => ({ subscribeRun: () => () => undefined, openRunLiveStream: (_i: string, _m: unknown, close: (w: 'fallback') => void) => (queueMicrotask(() => close('fallback')), () => undefined), fetchRunScreenshot: async () => null }));
vi.mock('../components/TaskStatsChart', () => ({ default: () => <div data-testid="chart" /> }));

import type { Comparison, ComparisonReport, ReportSide, TaskModes as TaskModesView } from '../decisionModel/api';
import { DecisionModelStatusProvider } from '../decisionModel/DecisionModelStatusProvider';
import { TaskAgentModeControl } from '../decisionModel/TaskAgentModeControl';
import { measureValue } from '../decisionModel/TaskModes';
import { ComparisonPage, measureRows } from '../pages/ComparisonPage';
import { TaskDetailPage } from '../pages/TaskDetailPage';
import { ConfirmProvider } from '../ui';
import { mockViewport } from './matchMedia';
import { POLICY_READS } from './policyFixtures';
import { TASK_ID, scheduledRow } from './taskFixtures';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

let restoreViewport: (() => void) | null = null;
afterEach(() => {
  restoreViewport?.();
  restoreViewport = null;
});

const CID = 'c0000000-0000-4000-8000-000000000001';
const R1 = 'r0000000-0000-4000-8000-000000000001';
const R2 = 'r0000000-0000-4000-8000-000000000002';
const PAIR: Comparison = {
  id: CID,
  taskId: TASK_ID,
  kind: 'paired',
  order: 'standard_first',
  status: 'done',
  stopReason: null,
  first: { runId: R1, mode: 'standard', status: 'succeeded' },
  second: { runId: R2, mode: 'decision_model', status: 'succeeded' },
  createdAt: '2026-12-06T10:00:00Z',
  updatedAt: '2026-12-06T10:10:00Z',
};

function side(arm: 'first' | 'second', over: Partial<ReportSide> = {}): ReportSide {
  const dm = arm === 'second';
  return {
    arm,
    mode: dm ? 'decision_model' : 'standard',
    runId: dm ? R2 : R1,
    exists: true,
    status: 'succeeded',
    stopReason: 'finished',
    startedAt: '2026-12-06T10:00:00Z',
    finishedAt: '2026-12-06T10:03:00Z',
    workingMs: dm ? 95_000 : 140_000,
    modelMs: dm ? 30_000 : 80_000,
    wallMs: 180_000,
    modelCalls: dm ? 4 : 9,
    inputTokens: dm ? 12_000 : 40_000,
    cachedInputTokens: 0,
    outputTokens: dm ? 800 : 2_400,
    totalTokens: dm ? 12_800 : 42_400,
    costUsd: dm ? 0.04 : 0.12,
    costKnown: true,
    decisionModel: { calls: dm ? 6 : 0, failures: 0, inputTokens: dm ? 3000 : 0, estimatedCostUsd: dm ? 0.0004 : 0, estimate: true },
    steps: 3,
    deciders: dm ? { llm: 1, decision_model: 2, procedure: 0 } : { llm: 3, decision_model: 0, procedure: 0 },
    handBacks: dm ? [{ reason: 'commit_class', count: 1 }] : [],
    stalls: 0,
    escalations: 0,
    questions: dm ? 1 : 0,
    takeovers: 0,
    findings: [],
    timeline: [
      { seq: 1, kind: 'action', action: 'navigate', ok: true, phase: 'done', at: '2026-12-06T10:00:01Z', durationMs: 900, decider: dm ? 'decision_model' : 'llm', summary: 'Opened the fares page' },
      { seq: 2, kind: 'action', action: 'click', ok: true, phase: 'done', at: '2026-12-06T10:00:05Z', durationMs: 300, decider: dm ? 'decision_model' : 'llm', summary: 'Clicked Search' },
      { seq: 3, kind: 'finish', action: null, ok: true, phase: 'done', at: '2026-12-06T10:00:09Z', durationMs: null, decider: 'llm', summary: 'Cheapest fare found' },
    ],
    timelineTruncated: false,
    ...over,
  };
}
const REPORT: ComparisonReport = {
  comparison: PAIR,
  outputs: { declared: true, equal: false, keys: [{ key: 'fare', label: 'Fare', equal: false }, { key: 'airline', label: 'Airline', equal: true }] },
  first: side('first'),
  second: side('second'),
};

function Where() {
  const l = useLocation();
  return <div data-testid="where">{`${l.pathname}${l.search}`}</div>;
}

function mountCompare(response: unknown = REPORT, permissions = ['runs:read']) {
  const host = createTestPlatformHost({ permissions, responses: { [`GET /decision-model/comparisons/${CID}/report`]: response } });
  render(
    <PlatformHostProvider host={host}>
      <MemoryRouter initialEntries={[`/decision-model/comparisons/${CID}`]}>
        <Routes>
          <Route path="/decision-model/comparisons/:id" element={<ComparisonPage />} />
        </Routes>
      </MemoryRouter>
    </PlatformHostProvider>,
  );
  return host;
}

describe('the Compare page (E62.13)', () => {
  it('shows both runs side by side, every measure from the report, the outputs that differ, and a decider on each step', async () => {
    restoreViewport = mockViewport(1440);
    mountCompare();
    expect(await screen.findByRole('heading', { level: 1, name: 'Compare the modes' })).toBeInTheDocument();
    const measures = screen.getByTestId('compare-measures');
    expect(within(measures).getByText('Working time')).toBeInTheDocument();
    expect(within(measures).getByText('2 min 20 s')).toBeInTheDocument();
    expect(within(measures).getByText('1 min 35 s')).toBeInTheDocument();
    expect(within(measures).getByText('6 calls, ~$0.00040 (estimate)')).toBeInTheDocument();
    expect(within(measures).getByText('Would commit something 1')).toBeInTheDocument();
    expect(screen.getByTestId('compare-outputs')).toHaveTextContent('Different: Fare.');
    const second = screen.getByTestId('compare-timeline-second');
    expect(second.querySelectorAll('[data-decider="decision_model"]')).toHaveLength(2);
    expect(second.querySelectorAll('[data-decider="llm"]')).toHaveLength(1);
    expect(within(second).getAllByText('Decision model', { selector: '.MuiChip-label' })).toHaveLength(2);
    expect(screen.getByTestId('compare-timeline-first').querySelectorAll('[data-decider="llm"]')).toHaveLength(3);
    expect(screen.getAllByRole('link', { name: 'Open run' }).map((a) => a.getAttribute('href'))).toEqual([`/runs/${R1}`, `/runs/${R2}`]);
    expect(screen.getByRole('link', { name: /Task/ })).toHaveAttribute('href', `/tasks/${TASK_ID}?tab=modes`);
  });

  it('shows a queued second run as not started, with no numbers', async () => {
    mountCompare({ ...REPORT, comparison: { ...PAIR, status: 'first_running' }, second: side('second', { exists: false, runId: null, status: null, timeline: [] }) });
    expect(await screen.findByTestId('compare-timeline-second')).toHaveTextContent('Not started yet');
    expect(measureRows({ ...REPORT, second: side('second', { exists: false }) }).every((r) => r.second === '-')).toBe(true);
  });

  it('shows not found for a comparison that is not the owner’s', async () => {
    mountCompare(() => Promise.reject(createTestApiError(404, 'Comparison not found')));
    expect(await screen.findByText('Comparison not found')).toBeInTheDocument();
  });
});

const MODES: TaskModesView = {
  taskId: TASK_ID,
  last: 50,
  standard: { runs: 10, succeeded: 9, successRate: { k: 9, n: 10, value: 0.9, low: 0.6, high: 0.98 }, costKnown: true, measures: { workingMs: { n: 10, median: 140_000, low: 120_000, high: 160_000 } }, deciders: { llm: 40, decision_model: 0, procedure: 0 } },
  decisionModel: { runs: 10, succeeded: 9, successRate: { k: 9, n: 10, value: 0.9, low: 0.6, high: 0.98 }, costKnown: true, measures: { workingMs: { n: 10, median: 90_000, low: 80_000, high: 100_000 } }, deciders: { llm: 12, decision_model: 26, procedure: 2 } },
  deltas: [
    { measure: 'successRate', better: 'higher', standard: 0.9, decisionModel: 0.9, delta: 0, verdict: 'same' },
    { measure: 'workingMs', better: 'lower', standard: 140_000, decisionModel: 90_000, delta: -50_000, verdict: 'better' },
    { measure: 'stalls', better: 'lower', standard: 0, decisionModel: 1, delta: 1, verdict: 'within_noise' },
  ],
};

function mountTask(available: boolean, entry = `/tasks/${TASK_ID}`) {
  const host = createTestPlatformHost({
    permissions: ['tasks:read', 'tasks:write', 'runs:read', 'runs:write', 'agent_policies:read', 'user_settings:read'],
    responses: {
      ...POLICY_READS,
      'GET /fleet/hosts': [],
      [`GET /tasks/${TASK_ID}`]: scheduledRow(),
      [`GET /tasks/${TASK_ID}/stats`]: { days: 30, timezone: 'UTC', totals: { runs: 0, succeeded: 0, failed: 0, cancelled: 0, successRate: null, costUsd: 0, costKnown: true }, avgDurationSeconds: null, p95DurationSeconds: null, avgSteps: null, avgCostPerSuccessUsd: null, series: [], stopReasons: [] },
      'GET /runs': { items: [], nextCursor: null },
      'GET /runs/counts': { total: 0, live: 0, byStatus: { queued: 0, running: 0, waiting_human: 0, succeeded: 0, failed: 0, cancelled: 0 }, costUsd: 0, costKnown: true },
      [`GET /tasks/${TASK_ID}/mail-triggers`]: [],
      'GET /schedules': [],
      'GET /me/decision-model': { adminEnabled: available, available, enabled: available, defaultMode: 'standard' },
      [`GET /tasks/${TASK_ID}/decision-model`]: { taskId: TASK_ID, safeToRunTwice: true, policy: { id: 'builtin:balanced', name: 'Balanced' }, effective: { mode: 'compare', source: 'policy' } },
      [`GET /tasks/${TASK_ID}/decision-model/comparisons`]: { items: [PAIR] },
      [`GET /tasks/${TASK_ID}/decision-model/modes`]: MODES,
    },
  });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[entry]}>
          <Where />
          <DecisionModelStatusProvider>
            <Routes>
              <Route path="/tasks/:id" element={<TaskDetailPage />} />
            </Routes>
          </DecisionModelStatusProvider>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}

describe('the task Modes tab (E62.13)', () => {
  it('is not there while the decision model is not available: the page has no tabs, as before', async () => {
    const host = mountTask(false, `/tasks/${TASK_ID}?tab=modes`);
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() => expect(host.requests.some((r) => r.path === '/me/decision-model')).toBe(true));
    expect(screen.queryByTestId('task-tabs')).toBeNull();
    expect(screen.queryByTestId('task-modes')).toBeNull();
    expect(host.requests.some((r) => r.path.includes('/decision-model/modes'))).toBe(false);
  });

  it('shows each measure per mode with the benchmark’s reading, the deciders, and the comparisons linking to their page', async () => {
    restoreViewport = mockViewport(1440);
    mountTask(true);
    fireEvent.click(await screen.findByTestId('task-tab-modes'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/tasks/${TASK_ID}?tab=modes`));
    const modes = await screen.findByTestId('task-modes');
    await within(modes).findByText('Working time');
    expect(modes.querySelector('[data-verdict="better"]')).not.toBeNull();
    expect(modes.querySelector('[data-verdict="within_noise"]')).toHaveTextContent('Within noise');
    expect(modes.querySelector('[data-verdict="same"]')).toHaveTextContent('No change');
    expect(within(modes).getByTestId('task-modes-deciders')).toHaveTextContent('LLM 12 · Decision model 26 · Procedure 2');
    expect(await within(modes).findByRole('link', { name: /Compare now: Standard first/ })).toHaveAttribute('href', `/decision-model/comparisons/${CID}`);
    expect(screen.getByTestId('task-columns')).not.toBeVisible();
  });

  it('formats each measure as a person reads it', () => {
    expect(measureValue('successRate', 0.9)).toBe('90%');
    expect(measureValue('workingMs', 95_000)).toBe('1 min 35 s');
    expect(measureValue('decisionModelCostUsd', 0.0004)).toBe('~$0.00040');
    expect(measureValue('steps', null)).toBe('-');
  });
});

describe('Compare now links to the Compare page (E62.13)', () => {
  it('shows "Open the comparison" next to the last pair', async () => {
    const host = createTestPlatformHost({
      permissions: ['tasks:read', 'tasks:write', 'runs:write', 'user_settings:read'],
      responses: {
        'GET /me/decision-model': { adminEnabled: true, available: true, enabled: true, defaultMode: 'standard' },
        [`GET /tasks/${TASK_ID}/decision-model`]: { taskId: TASK_ID, safeToRunTwice: true, policy: { id: 'builtin:balanced', name: 'Balanced' }, effective: { mode: 'compare', source: 'policy' } },
        [`GET /tasks/${TASK_ID}/decision-model/comparisons`]: { items: [PAIR] },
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
    expect(await screen.findByTestId('task-compare-open')).toHaveAttribute('href', `/decision-model/comparisons/${CID}`);
  });
});
