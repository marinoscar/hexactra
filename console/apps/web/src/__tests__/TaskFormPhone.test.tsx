// The task form's Phone calls section (E64.16, #1519): hidden while the owner's phone is off (the switch is E64.15's, read through
// `usePhoneEnabled`), and then an edit keeps the task's phone fields; shown, it edits them, keeps numbers in E.164 and refuses what is never called.
import { configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost } from '@marinoscar/platform-web/testing';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TaskCreatePage } from '../pages/TaskCreatePage';
import { TaskEditPage } from '../pages/TaskEditPage';
import { formatUsNumber } from '../taskForm/PhoneCallsSection';
import { addNumbers, allowedNumberProblem, createBody, emptyValues, patchBody, valuesFromTask, type TaskWithSchedules } from '../taskForm/values';
import { ConfirmProvider, ToastHost, dismissToast } from '../ui';
import { POLICY_READS } from './policyFixtures';

const phone = vi.hoisted(() => ({ on: false, recordCalls: false }));
vi.mock('../phone/usePhoneEnabled', () => ({ usePhoneEnabled: () => phone.on, usePhoneSettings: () => ({ on: phone.on, recordCalls: phone.on && phone.recordCalls }) }));

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 5_000 });

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const NEW_ID = '44444444-4444-4444-8444-444444444444';
const PERMS = ['tasks:read', 'tasks:write', 'runs:write'];
const TASK: TaskWithSchedules = {
  id: TASK_ID,
  name: 'Call the shop',
  goal: 'Ask the shop when my order ships',
  profile: 'default',
  hostId: null,
  hostFallback: true,
  allowedDomains: [],
  confirmRiskyActions: false,
  policyId: null,
  recordCalls: true,
  phoneInstructions: 'Be brief.',
  allowedNumbers: ['+15550100199'],
  summary: { schedules: [] },
};

function mount(path: string) {
  const host = createTestPlatformHost({
    permissions: PERMS,
    responses: { ...POLICY_READS, 'GET /fleet/hosts': [], 'POST /tasks': { ...TASK, id: NEW_ID }, [`GET /tasks/${TASK_ID}?include=summary`]: TASK, [`PATCH /tasks/${TASK_ID}`]: TASK },
  });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/tasks/new" element={<TaskCreatePage />} />
            <Route path="/tasks/:id/edit" element={<TaskEditPage />} />
            <Route path="/tasks/:id" element={<div>task page</div>} />
          </Routes>
        </MemoryRouter>
        <ToastHost />
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return { sent: (method: string, at: string) => host.requests.filter((r) => r.method === method && r.path === at) };
}
const save = () => screen.getByRole('button', { name: 'Save' });

afterEach(() => {
  phone.on = false;
  phone.recordCalls = false;
  dismissToast();
});

describe('the Phone calls section', () => {
  it('is hidden while the phone is off, and an edit keeps the task phone fields', async () => {
    const { sent } = mount(`/tasks/${TASK_ID}/edit`);
    await screen.findByRole('form', { name: 'Edit task' });
    expect(screen.queryByRole('region', { name: 'Phone calls' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Call the store' } });
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    await waitFor(() => expect(sent('PATCH', `/tasks/${TASK_ID}`)).toHaveLength(1));
    expect(sent('PATCH', `/tasks/${TASK_ID}`)[0]!.body).toEqual({ name: 'Call the store' });
  });

  it('is hidden on a new task while the phone is off, and sends no phone field', async () => {
    const { sent } = mount('/tasks/new');
    await screen.findByRole('form', { name: 'New task' });
    expect(screen.queryByRole('region', { name: 'Phone calls' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Plain' } });
    fireEvent.change(screen.getByLabelText(/^Goal/), { target: { value: 'Look at example.test' } });
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    await waitFor(() => expect(sent('POST', '/tasks')).toHaveLength(1));
    const body = sent('POST', '/tasks')[0]!.body as Record<string, unknown>;
    for (const key of ['recordCalls', 'phoneInstructions', 'allowedNumbers']) expect(body).not.toHaveProperty(key);
  });

  it("a new task starts from the owner's Record call audio default; a copy keeps its own (#1599)", async () => {
    phone.on = true;
    phone.recordCalls = true;
    const { sent } = mount('/tasks/new');
    await screen.findByRole('form', { name: 'New task' });
    const section = screen.getByRole('region', { name: 'Phone calls' });
    await waitFor(() => expect(within(section).getByRole('switch', { name: 'Record call audio' })).toBeChecked());
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Call the shop' } });
    fireEvent.change(screen.getByLabelText(/^Goal/), { target: { value: 'Ask when my order ships' } });
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    await waitFor(() => expect(sent('POST', '/tasks')).toHaveLength(1));
    expect(sent('POST', '/tasks')[0]!.body).toMatchObject({ recordCalls: true });
  });

  it('with the phone on, edits the three fields and keeps numbers in E.164', async () => {
    phone.on = true;
    const { sent } = mount('/tasks/new');
    await screen.findByRole('form', { name: 'New task' });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Call the shop' } });
    fireEvent.change(screen.getByLabelText(/^Goal/), { target: { value: 'Ask when my order ships' } });
    const section = screen.getByRole('region', { name: 'Phone calls' });
    const record = within(section).getByRole('switch', { name: 'Record call audio' });
    expect(record).not.toBeChecked();
    fireEvent.click(record);
    fireEvent.change(within(section).getByLabelText("Instructions for this task's calls"), { target: { value: 'Be brief.' } });
    const numbers = within(section).getByRole('combobox', { name: 'Allowed numbers' });
    fireEvent.change(numbers, { target: { value: '(555) 010-0199, 911,' } });
    expect(within(section).getByText('(555) 010-0199')).toBeInTheDocument();
    expect(within(section).getByText(/“911”: Emergency and service numbers/)).toBeInTheDocument();
    expect(numbers).toHaveValue('911');
    fireEvent.change(numbers, { target: { value: '' } });
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    await waitFor(() => expect(sent('POST', '/tasks')).toHaveLength(1));
    expect(sent('POST', '/tasks')[0]!.body).toMatchObject({ recordCalls: true, phoneInstructions: 'Be brief.', allowedNumbers: ['+15550100199'] });
  });
});

describe('the phone values', () => {
  it('adds numbers in E.164, once, and refuses what is never called', () => {
    expect(addNumbers(['+15550100199'], ['555.010.0199', '1-555-010-0100', '+44 20 7946 0958'])).toEqual({ numbers: ['+15550100199', '+15550100100'], refused: [{ entry: '+44 20 7946 0958', message: 'Only United States numbers can be called' }] });
    expect(allowedNumberProblem(['+15550100199'])).toBeNull();
    expect(allowedNumberProblem(['1-900-555-0199'])).toMatch(/Premium-rate/);
    expect(formatUsNumber('+15550100199')).toBe('(555) 010-0199');
  });

  it('a create sends them only when set; a patch only when changed', () => {
    expect(createBody({ ...emptyValues(), name: 'a', goal: 'b' }, { sendPolicy: false })).not.toHaveProperty('recordCalls');
    const saved = valuesFromTask(TASK);
    const { schedules: _s, ...fields } = saved;
    expect(patchBody(fields, fields, { sendPolicy: false })).toBeNull();
    expect(patchBody({ ...fields, phoneInstructions: '  ' }, fields, { sendPolicy: false })).toEqual({ phoneInstructions: null });
  });
});
