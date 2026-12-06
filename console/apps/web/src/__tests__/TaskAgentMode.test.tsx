// A task's "Agent" section (E62.8, #1403): the decision model toggle (Use my default · On · Off) with "Compare with today's agent"
// under it, shown only while the administrator's switch AND the owner's own are on, with what the next run takes and where that comes
// from; and the task edit page shows it above the form, beside the Knowledge Graph.
import { configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../components/TaskForm', () => ({ TaskForm: () => <form data-testid="task-form" />, taskPath: (id: string) => `/tasks/${id}` }));
vi.mock('../taskForm/values', () => ({ valuesFromTask: () => ({}) }));

import { DecisionModelStatusProvider } from '../decisionModel/DecisionModelStatusProvider';
import { effectiveLine, TaskAgentModeControl } from '../decisionModel/TaskAgentModeControl';
import { TaskEditPage } from '../pages/TaskEditPage';
import { taskRow, TASK_ID } from './taskFixtures';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const DEFAULT = { taskId: TASK_ID, agentMode: 'default', safeToRunTwice: false, effective: { mode: 'decision_model', source: 'user', reason: 'default' } };

function renderControl(me: Record<string, unknown>, permissions = ['tasks:read', 'tasks:write', 'user_settings:read']) {
  let current: Record<string, unknown> = DEFAULT;
  const host = createTestPlatformHost({
    permissions,
    responses: {
      'GET /me/decision-model': { adminEnabled: true, available: true, enabled: true, defaultMode: 'decision_model', ...me },
      [`GET /tasks/${TASK_ID}/decision-model`]: () => current,
      [`PUT /tasks/${TASK_ID}/decision-model`]: (r: TestApiRequest) => {
        const agentMode = (r.body as { agentMode: string }).agentMode;
        current = { ...current, agentMode, effective: agentMode === 'default' ? DEFAULT.effective : { mode: agentMode, source: 'task' } };
        return current;
      },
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
const asked = (host: { requests: TestApiRequest[] }, path: string) => host.requests.filter((r) => r.path === path);

describe('the task Agent section (E62.8)', () => {
  it('shows "Use my default" first, with the effective mode from your settings', async () => {
    renderControl({});
    expect(await screen.findByTestId('task-agent-mode')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Use my default' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'On' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'Off' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: "Compare with today's agent" })).not.toBeChecked();
    expect(screen.getByTestId('task-agent-mode-effective')).toHaveTextContent('Next run: Decision model, from your settings');
    expect(screen.getByTestId('task-agent-mode-chip')).toHaveTextContent('Decision model');
  });

  it('On, Off and Compare save on their own through the task setting route', async () => {
    const host = renderControl({});
    fireEvent.click(await screen.findByRole('radio', { name: 'Off' }));
    await waitFor(() => expect(screen.getByTestId('task-agent-mode-effective')).toHaveTextContent("Next run: Standard, from this task"));
    fireEvent.click(screen.getByRole('radio', { name: "Compare with today's agent" }));
    await waitFor(() => expect(screen.getByRole('radio', { name: "Compare with today's agent" })).toBeChecked());
    expect(asked(host, `/tasks/${TASK_ID}/decision-model`).filter((r) => r.method === 'PUT').map((r) => r.body)).toEqual([{ agentMode: 'standard' }, { agentMode: 'compare' }]);
  });

  it("is hidden while the administrator's switch is off, and asks nothing about the task", async () => {
    const host = renderControl({ adminEnabled: false, available: false, enabled: true });
    await waitFor(() => expect(host.requests.some((r) => r.path === '/me/decision-model')).toBe(true));
    expect(screen.queryByTestId('task-agent-mode')).toBeNull();
    expect(asked(host, `/tasks/${TASK_ID}/decision-model`)).toEqual([]);
  });

  it("is hidden while the owner's own switch is off", async () => {
    const host = renderControl({ enabled: false });
    await waitFor(() => expect(host.requests.some((r) => r.path === '/me/decision-model')).toBe(true));
    expect(screen.queryByTestId('task-agent-mode')).toBeNull();
    expect(asked(host, `/tasks/${TASK_ID}/decision-model`)).toEqual([]);
  });

  it('says where the mode comes from', () => {
    expect(effectiveLine({ effective: { mode: 'compare', source: 'user', reason: 'default' } })).toBe('Compare, from your settings');
    expect(effectiveLine({ effective: { mode: 'decision_model', source: 'task' } })).toBe('Decision model, from this task');
    expect(effectiveLine({ effective: { mode: 'standard', source: 'forced_standard', reason: 'no_key' } })).toBe('Standard: the decision model has no key yet');
  });

  it('the edit page shows it above the form', async () => {
    const host = createTestPlatformHost({
      permissions: ['tasks:read', 'tasks:write', 'user_settings:read'],
      responses: {
        [`GET /tasks/${TASK_ID}`]: taskRow(),
        'GET /me/decision-model': { adminEnabled: true, available: true, enabled: true, defaultMode: 'standard' },
        [`GET /tasks/${TASK_ID}/decision-model`]: { ...DEFAULT, effective: { mode: 'standard', source: 'user', reason: 'default' } },
      },
    });
    render(
      <PlatformHostProvider host={host}>
        <MemoryRouter initialEntries={[`/tasks/${TASK_ID}/edit`]}>
          <DecisionModelStatusProvider>
            <Routes>
              <Route path="/tasks/:id/edit" element={<TaskEditPage />} />
            </Routes>
          </DecisionModelStatusProvider>
        </MemoryRouter>
      </PlatformHostProvider>,
    );
    const control = await screen.findByTestId('task-agent-mode');
    const form = await screen.findByTestId('task-form');
    expect(control.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('task-agent-mode-effective')).toHaveTextContent('Next run: Standard, from your settings');
  });
});
