// The decision model's Agent sections (E62.8, #1403; E62.16, #1452). On a policy's page: the toggle (Use my default · On · Off) with
// "Compare with today's agent" under it, built-ins included (the user's own setting), shown only while the administrator's switch AND the
// user's own are on. On a task's page: no toggle, only what the next run takes and from which policy, with a link to that policy; the task
// form has no Agent section at all.
import { configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../components/TaskForm', () => ({ TaskForm: () => <form data-testid="task-form" />, taskPath: (id: string) => `/tasks/${id}` }));
vi.mock('../taskForm/values', () => ({ valuesFromTask: () => ({}) }));

import { DecisionModelStatusProvider } from '../decisionModel/DecisionModelStatusProvider';
import { PolicyAgentModeControl } from '../decisionModel/PolicyAgentModeControl';
import { effectiveLine, TaskAgentModeControl } from '../decisionModel/TaskAgentModeControl';
import { AgentPolicyEditorPage } from '../pages/AgentPolicyEditorPage';
import { TaskEditPage } from '../pages/TaskEditPage';
import { ConfirmProvider } from '../ui';
import { BALANCED, POLICY_READS } from './policyFixtures';
import { taskRow, TASK_ID } from './taskFixtures';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const POLICY = 'builtin:balanced';
const POLICY_PATH = `/agent-policies/${encodeURIComponent(POLICY)}/decision-model`;
const DEFAULT = { policyId: POLICY, policyName: 'Balanced', agentMode: 'default', effective: { mode: 'decision_model', source: 'user', reason: 'default' } };
const TASK = { taskId: TASK_ID, safeToRunTwice: false, policy: { id: POLICY, name: 'Balanced' }, effective: { mode: 'decision_model', source: 'policy' } };

function renderPolicy(me: Record<string, unknown>, permissions = ['agent_policies:read', 'agent_policies:write', 'user_settings:read']) {
  let current: Record<string, unknown> = DEFAULT;
  const host = createTestPlatformHost({
    permissions,
    responses: {
      'GET /me/decision-model': { adminEnabled: true, available: true, enabled: true, defaultMode: 'decision_model', ...me },
      [`GET ${POLICY_PATH}`]: () => current,
      [`PUT ${POLICY_PATH}`]: (r: TestApiRequest) => {
        const agentMode = (r.body as { agentMode: string }).agentMode;
        current = { ...current, agentMode, effective: agentMode === 'default' ? DEFAULT.effective : { mode: agentMode, source: 'policy' } };
        return current;
      },
    },
  });
  render(
    <PlatformHostProvider host={host}>
      <MemoryRouter>
        <DecisionModelStatusProvider>
          <PolicyAgentModeControl policyId={POLICY} />
        </DecisionModelStatusProvider>
      </MemoryRouter>
    </PlatformHostProvider>,
  );
  return host;
}
function renderTask(me: Record<string, unknown> = {}, permissions = ['tasks:read', 'tasks:write', 'agent_policies:read', 'user_settings:read']) {
  const host = createTestPlatformHost({
    permissions,
    responses: {
      'GET /me/decision-model': { adminEnabled: true, available: true, enabled: true, defaultMode: 'standard', ...me },
      [`GET /tasks/${TASK_ID}/decision-model`]: TASK,
      [`GET /tasks/${TASK_ID}/decision-model/comparisons`]: { items: [] },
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

describe("a policy's Agent section (E62.16)", () => {
  it('shows "Use my default" first, with the effective mode from your settings', async () => {
    renderPolicy({});
    expect(await screen.findByTestId('policy-agent-mode')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Use my default' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'On' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'Off' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: "Compare with today's agent" })).not.toBeChecked();
    expect(screen.getByTestId('policy-agent-mode-effective')).toHaveTextContent('Runs with this policy: Decision model, from your settings');
    expect(screen.getByTestId('policy-agent-mode-chip')).toHaveTextContent('Decision model');
  });

  it("On, Off and Compare save on their own through the policy's route", async () => {
    const host = renderPolicy({});
    fireEvent.click(await screen.findByRole('radio', { name: 'Off' }));
    await waitFor(() => expect(screen.getByTestId('policy-agent-mode-effective')).toHaveTextContent('Runs with this policy: Standard, from the Balanced policy'));
    fireEvent.click(screen.getByRole('radio', { name: "Compare with today's agent" }));
    await waitFor(() => expect(screen.getByRole('radio', { name: "Compare with today's agent" })).toBeChecked());
    expect(asked(host, POLICY_PATH).filter((r) => r.method === 'PUT').map((r) => r.body)).toEqual([{ agentMode: 'standard' }, { agentMode: 'compare' }]);
  });

  it('is read-only without agent_policies:write', async () => {
    renderPolicy({}, ['agent_policies:read', 'user_settings:read']);
    expect(await screen.findByTestId('policy-agent-mode')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'On' })).toBeDisabled();
  });

  it("is hidden while the administrator's switch is off, and asks nothing about the policy", async () => {
    const host = renderPolicy({ adminEnabled: false, available: false, enabled: true });
    await waitFor(() => expect(host.requests.some((r) => r.path === '/me/decision-model')).toBe(true));
    expect(screen.queryByTestId('policy-agent-mode')).toBeNull();
    expect(asked(host, POLICY_PATH)).toEqual([]);
  });

  it("a built-in policy's page shows it too, above the read-only editor", async () => {
    const host = createTestPlatformHost({
      permissions: ['agent_policies:read', 'agent_policies:write', 'user_settings:read'],
      responses: { ...POLICY_READS, 'GET /agent-policies/builtin:balanced': BALANCED, 'GET /me/decision-model': { adminEnabled: true, available: true, enabled: true, defaultMode: 'standard' }, [`GET ${POLICY_PATH}`]: DEFAULT },
    });
    render(
      <PlatformHostProvider host={host}>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[`/settings/agent-policies/${POLICY}`]}>
            <DecisionModelStatusProvider>
              <Routes>
                <Route path="/settings/agent-policies/:id" element={<AgentPolicyEditorPage />} />
              </Routes>
            </DecisionModelStatusProvider>
          </MemoryRouter>
        </ConfirmProvider>
      </PlatformHostProvider>,
    );
    const control = await screen.findByTestId('policy-agent-mode');
    expect(screen.getByRole('radio', { name: 'On' })).not.toBeDisabled();
    const editor = await screen.findByRole('form', { name: 'Policy editor' });
    expect(control.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is hidden while the user's own switch is off", async () => {
    const host = renderPolicy({ enabled: false });
    await waitFor(() => expect(host.requests.some((r) => r.path === '/me/decision-model')).toBe(true));
    expect(screen.queryByTestId('policy-agent-mode')).toBeNull();
    expect(asked(host, POLICY_PATH)).toEqual([]);
  });
});

describe("a task's Agent section (E62.8; no toggle since E62.16)", () => {
  it('says what the next run takes and from which policy, links to that policy, and has no toggle', async () => {
    renderTask();
    expect(await screen.findByTestId('task-agent-mode')).toBeInTheDocument();
    expect(screen.getByTestId('task-agent-mode-effective')).toHaveTextContent('Next run: Decision model, from the Balanced policy');
    expect(screen.getByTestId('task-agent-mode-policy')).toHaveAttribute('href', `/settings/agent-policies/${encodeURIComponent(POLICY)}`);
    expect(screen.queryAllByRole('radio')).toEqual([]);
    // Compare now stays on the task.
    expect(await screen.findByTestId('task-compare')).toBeInTheDocument();
  });

  it("is hidden while the owner's own switch is off", async () => {
    const host = renderTask({ enabled: false });
    await waitFor(() => expect(host.requests.some((r) => r.path === '/me/decision-model')).toBe(true));
    expect(screen.queryByTestId('task-agent-mode')).toBeNull();
    expect(asked(host, `/tasks/${TASK_ID}/decision-model`)).toEqual([]);
  });

  it('says where the mode comes from', () => {
    expect(effectiveLine({ effective: { mode: 'compare', source: 'user', reason: 'default' } })).toBe('Compare, from your settings');
    expect(effectiveLine({ effective: { mode: 'decision_model', source: 'policy' } }, 'Balanced')).toBe('Decision model, from the Balanced policy');
    expect(effectiveLine({ effective: { mode: 'standard', source: 'forced_standard', reason: 'no_key' } })).toBe('Standard: the decision model has no key yet');
  });

  it('the task form has no Agent section', async () => {
    const host = createTestPlatformHost({
      permissions: ['tasks:read', 'tasks:write', 'user_settings:read'],
      responses: {
        [`GET /tasks/${TASK_ID}`]: taskRow(),
        'GET /me/decision-model': { adminEnabled: true, available: true, enabled: true, defaultMode: 'standard' },
        [`GET /tasks/${TASK_ID}/decision-model`]: TASK,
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
    expect(await screen.findByTestId('task-form')).toBeInTheDocument();
    expect(screen.queryByTestId('task-agent-mode')).toBeNull();
    expect(asked(host, `/tasks/${TASK_ID}/decision-model`)).toEqual([]);
  });
});
