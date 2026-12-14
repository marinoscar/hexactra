// Health checks (E59.2, #1293): the Tasks page's Health column (and its phone card), the task page's switch, and Home's block.
import { configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestPlatformHost } from '@marinoscar/platform-web/testing';

import { TasksPage } from '../pages/TasksPage';
import { HealthBlock } from '../taskHealth/HealthBlock';
import { HealthSwitch } from '../taskHealth/HealthSwitch';
import { useTaskHealth, type TaskHealth, type TaskHealthList } from '../taskHealth/useTaskHealth';
import { ConfirmProvider } from '../ui';
import { mockViewport } from './matchMedia';
import { POLICY_READS } from './policyFixtures';
import { OTHER_ID, RUN_ID, TASK_ID, page, taskRow } from './taskFixtures';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

let restoreViewport: (() => void) | null = null;
afterEach(() => {
  restoreViewport?.();
  restoreViewport = null;
});

const FAILED: TaskHealth = {
  taskId: TASK_ID,
  taskName: 'Marriott keep-alive',
  on: true,
  source: 'default',
  site: 'marriott.com',
  status: 'failed',
  problem: 'asked',
  reason: 'marriott.com asked for the password (saved login rejected)',
  fix: 'Update your saved login for marriott.com with the password that works now, then run the task again.',
  lastRunId: RUN_ID,
  checkedAt: '2026-12-02T06:00:00.000Z',
  signedInAt: '2026-11-25T06:00:00.000Z',
};
const OFF: TaskHealth = { ...FAILED, taskId: OTHER_ID, taskName: 'Weekly order', on: false, source: 'default', site: null, status: null, problem: null, reason: null, fix: null, lastRunId: null, checkedAt: null, signedInAt: null };
const LIST: TaskHealthList = { items: [FAILED, OFF], sites: [{ site: 'marriott.com', signedInAt: '2026-11-25T06:00:00.000Z', status: 'failed' }] };

const ALL = ['tasks:read', 'tasks:write', 'runs:read', 'runs:write', 'agent_policies:read'];

function mountTasks(permissions = ALL): TestPlatformHost {
  const host = createTestPlatformHost({
    permissions,
    responses: { ...POLICY_READS, 'GET /tasks': page([taskRow({ name: 'Marriott keep-alive' }), taskRow({ id: OTHER_ID, name: 'Weekly order' })]), 'GET /tasks/health': LIST },
  });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={['/tasks']}>
          <Routes>
            <Route path="/tasks" element={<TasksPage />} />
            <Route path="/runs/:id" element={<div>run page</div>} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}

describe('the Tasks page Health column', () => {
  it('shows the last check of a checked task (Failed, why, a link to the run) and a dash for the others', async () => {
    mountTasks();
    const keep = (await screen.findByRole('row', { name: /Marriott keep-alive/ }));
    await waitFor(() => expect(within(keep).getByTestId('health-chip')).toHaveAttribute('data-health', 'failed'));
    expect(within(keep).getByText('Failed')).toBeInTheDocument();
    expect(within(keep).getByRole('link', { name: FAILED.reason! })).toHaveAttribute('href', `/runs/${RUN_ID}`);
    const other = screen.getByText('Weekly order').closest('tr')!;
    expect(within(other).getByTestId('health-cell-off')).toHaveTextContent('—');
    expect(screen.getByRole('columnheader', { name: 'Health' })).toBeInTheDocument();
    // A failed check also shows the Health checks block above the list (E63.2, #1495: it was on the removed Overview page).
    expect(within(screen.getByTestId('home-health')).getByTestId('home-health-failed')).toHaveTextContent('Marriott keep-alive needs attention');
  });

  it('shows it on the phone card of a checked task only', async () => {
    restoreViewport = mockViewport(390);
    mountTasks();
    const card = await screen.findByRole('article', { name: 'Task Marriott keep-alive' }).catch(() => screen.findByLabelText('Task Marriott keep-alive'));
    await waitFor(() => expect(within(card).getByTestId('health-chip')).toHaveAttribute('data-health', 'failed'));
    expect(within(screen.getByLabelText('Task Weekly order')).queryByTestId('health-chip')).toBeNull();
  });
});

function SwitchHarness({ taskId, canWrite }: { taskId: string; canWrite: boolean }) {
  const health = useTaskHealth();
  return <HealthSwitch taskId={taskId} health={health} canWrite={canWrite} />;
}

function mountSwitch(taskId: string, put: TaskHealth, permissions = ALL): TestPlatformHost {
  const host = createTestPlatformHost({ permissions, responses: { 'GET /tasks/health': LIST, [`PUT /tasks/${taskId}/health`]: put } });
  render(
    <PlatformHostProvider host={host}>
      <MemoryRouter>
        <SwitchHarness taskId={taskId} canWrite={permissions.includes('tasks:write')} />
      </MemoryRouter>
    </PlatformHostProvider>,
  );
  return host;
}

describe("the task page's Health check switch", () => {
  it('is on by default for a keep-alive and says why; turning it off sends PUT with false', async () => {
    const host = mountSwitch(TASK_ID, { ...FAILED, on: false, source: 'owner' });
    const sw = await screen.findByRole('switch', { name: 'Health check' }).catch(() => screen.findByRole('checkbox', { name: 'Health check' }));
    expect(sw).toBeChecked();
    expect(screen.getByText(/On because this looks like a keep-alive/)).toBeInTheDocument();
    expect(screen.getByTestId('task-health-reason')).toHaveTextContent('marriott.com asked for the password (saved login rejected).');
    expect(screen.getByText('marriott.com: signed in as of Nov 25, 2026')).toBeInTheDocument();
    fireEvent.click(sw);
    await waitFor(() => expect(host.requests.find((r) => r.method === 'PUT')).toMatchObject({ path: `/tasks/${TASK_ID}/health`, body: { enabled: false } }));
    await waitFor(() => expect(sw).not.toBeChecked());
    expect(screen.getByRole('button', { name: 'Use the default' })).toBeInTheDocument();
  });

  it('can be turned on for any task; read-only without tasks:write', async () => {
    const host = mountSwitch(OTHER_ID, { ...OFF, on: true, source: 'owner' });
    const sw = await screen.findByRole('switch', { name: 'Health check' }).catch(() => screen.findByRole('checkbox', { name: 'Health check' }));
    expect(sw).not.toBeChecked();
    fireEvent.click(sw);
    await waitFor(() => expect(host.requests.find((r) => r.method === 'PUT')).toMatchObject({ body: { enabled: true } }));
  });

  it('is disabled for a viewer who may only read tasks', async () => {
    mountSwitch(TASK_ID, FAILED, ['tasks:read']);
    const sw = await screen.findByRole('switch', { name: 'Health check' }).catch(() => screen.findByRole('checkbox', { name: 'Health check' }));
    expect(sw).toBeDisabled();
  });
});

describe("Home's Health checks block", () => {
  it('names what broke, the fix and the run, then each checked task and the sites', () => {
    render(
      <PlatformHostProvider host={createTestPlatformHost({})}>
        <MemoryRouter>
          <HealthBlock health={LIST} />
        </MemoryRouter>
      </PlatformHostProvider>,
    );
    const block = screen.getByRole('region', { name: 'Health checks' });
    expect(within(block).getByTestId('home-health-failed')).toHaveTextContent('Marriott keep-alive needs attention: marriott.com asked for the password (saved login rejected)');
    expect(within(block).getByRole('link', { name: 'Open the run' })).toHaveAttribute('href', `/runs/${RUN_ID}`);
    expect(within(block).queryByText('Weekly order')).toBeNull();
    expect(within(block).getByTestId('home-health-sites')).toHaveTextContent('marriott.com: signed in as of Nov 25, 2026');
  });

  it('is not shown without a checked task', () => {
    const { container } = render(
      <MemoryRouter>
        <HealthBlock health={{ items: [OFF], sites: [] }} />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
