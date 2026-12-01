// Task export and import (#1257): Export in a task's menu downloads the file; Import on the Tasks page sends it, then says what came in.
import { configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestApiError, createTestBlobResponse, createTestPlatformHost } from '@marinoscar/platform-web/testing';

import { TasksPage } from '../pages/TasksPage';
import { readTaskFile } from '../taskTransfer/api';
import { ConfirmProvider, ToastHost } from '../ui';
import { POLICY_READS } from './policyFixtures';
import { TASK_ID, page, taskRow } from './taskFixtures';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const ALL = ['tasks:read', 'tasks:write', 'runs:read', 'runs:write', 'agent_policies:read'];
const NEW_ID = '00000000-0000-4000-8000-0000000000aa';
const FILE = { format: 'hexactra.task', formatVersion: 1, exportedAt: '2026-12-01T00:00:00Z', task: { name: 'Check fare', goal: 'Find the cheapest fare' } };

afterEach(() => vi.restoreAllMocks());

function mount(responses: Record<string, unknown>, permissions = ALL) {
  const host = createTestPlatformHost({ permissions, responses: { ...POLICY_READS, 'GET /tasks': page([taskRow()]), ...responses } });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <ToastHost />
        <MemoryRouter initialEntries={['/tasks']}>
          <Routes>
            <Route path="/tasks" element={<TasksPage />} />
            <Route path="/tasks/:id" element={<div>task page</div>} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}

const pickFile = (content: string, name = 'Check fare.hexactra-task.json') =>
  fireEvent.change(screen.getByTestId('task-import-file'), { target: { files: [new File([content], name, { type: 'application/json' })] } });

describe('task export', () => {
  it('downloads the task file under the name the server gives', async () => {
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:task'), revokeObjectURL: vi.fn() });
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    const host = mount({
      [`GET /tasks/${TASK_ID}/export`]: createTestBlobResponse(JSON.stringify(FILE), {
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="Check fare.hexactra-task.json"',
      }),
    });
    const tr = (await screen.findByText('Check fare')).closest('tr')!;
    fireEvent.click(within(tr).getByRole('button', { name: 'More actions: Check fare' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Export/ }));
    await waitFor(() => expect(downloads).toEqual(['Check fare.hexactra-task.json']));
    expect(host.requests.some((r) => r.method === 'GET' && r.path === `/tasks/${TASK_ID}/export`)).toBe(true);
  });
});

describe('task import', () => {
  it('sends the file, reloads the list and says what came in, with a webhook secret shown once', async () => {
    const host = mount({
      'POST /tasks/import': {
        taskId: NEW_ID,
        name: 'Check fare (imported)',
        notes: [
          { code: 'renamed', message: 'A task named "Check fare" already exists: this one is "Check fare (imported)".' },
          { code: 'schedules_off', message: 'Its schedule is off: turn it on when you are ready.' },
          { code: 'webhook_secret', message: 'Delivery 1 (webhook) has a new signing secret.' },
        ],
        deliveries: [{ id: '00000000-0000-4000-8000-0000000000bb', kind: 'webhook', signingSecret: 'whsec_new' }],
      },
    });
    await screen.findByText('Check fare');
    const lists = host.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/tasks?')).length;
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    pickFile(JSON.stringify(FILE));
    const dialog = await screen.findByRole('dialog', { name: 'Task imported' });
    expect(host.requests.find((r) => r.method === 'POST' && r.path === '/tasks/import')?.body).toEqual(FILE);
    expect(within(dialog).getByText('Check fare (imported)')).toBeInTheDocument();
    const notes = within(dialog).getByRole('list', { name: 'Import notes' });
    expect(within(notes).getAllByRole('listitem').map((li) => li.getAttribute('data-code'))).toEqual(['renamed', 'schedules_off']);
    expect(within(dialog).getByTestId('signing-secret')).toHaveTextContent('whsec_new');
    expect(within(dialog).getByRole('link', { name: 'Open the task' })).toHaveAttribute('href', `/tasks/${NEW_ID}`);
    await waitFor(() => expect(host.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/tasks?')).length).toBeGreaterThan(lists));
  });

  it('refuses a file that is not a task file before calling the API', async () => {
    const host = mount({});
    await screen.findByText('Check fare');
    pickFile('{"kind":"hexactra.agent-policies"}', 'policies.json');
    expect(await screen.findByText(/policies.json is not a task file/)).toBeInTheDocument();
    expect(host.requests.some((r) => r.path === '/tasks/import')).toBe(false);
  });

  it("shows the server's reason when it refuses the file", async () => {
    mount({ 'POST /tasks/import': () => Promise.reject(createTestApiError(400, 'This task file is format version 2; this console reads up to version 1.')) });
    await screen.findByText('Check fare');
    pickFile(JSON.stringify({ ...FILE, formatVersion: 2 }));
    expect(await screen.findByText(/format version 2/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Task imported' })).not.toBeInTheDocument();
  });

  it('is not offered without tasks:write', async () => {
    mount({}, ['tasks:read', 'runs:read']);
    await screen.findByText('Check fare');
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument();
  });

  it('reads only a hexactra.task JSON file', () => {
    expect(readTaskFile(JSON.stringify(FILE))).toEqual(FILE);
    expect(readTaskFile('not json')).toBeNull();
    expect(readTaskFile('{"format":"other"}')).toBeNull();
  });
});
