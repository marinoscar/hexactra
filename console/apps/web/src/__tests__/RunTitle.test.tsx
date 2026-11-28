// The run's short title in the web app (E55.4, #1097): what a run is called (the title, else the task, else the start
// of the goal), the Runs list leading with it, and the run page with the title as its heading and the goal below.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost } from '@marinoscar/platform-web/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { RunGoal } from '../components/RunGoal';
import { RunList } from '../components/RunList';
import { goalExcerpt, runLabel, runRowLabel } from '../components/runLabel';
import { RunDetailPage } from '../pages/RunDetailPage';
import type { RunCounts, RunListItem } from '../types/runs';
import { ConfirmProvider } from '../ui';
import { mockViewport } from './matchMedia';

const uuid = (i: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`;
const TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LONG = `Using Google Messages at https://messages.example.test/web, send ONE text message to ⟦Valeria Marin⟧ saying exactly: "⟦I hope you feel better soon⟧". ${'Read each screen once before acting. Do not read it again unless your last action changed it. '.repeat(20)}`;

function run(i: number, over: Partial<RunListItem> = {}): RunListItem {
  const created = Date.parse('2026-11-28T12:00:00Z') - i * 60_000;
  return {
    id: uuid(i),
    taskId: null,
    taskName: null,
    status: 'succeeded',
    trigger: 'manual',
    goal: `Goal ${i}`,
    title: '',
    profile: 'default',
    result: null,
    error: null,
    cancelRequested: false,
    stepCount: 4,
    costUsd: 0,
    costKnown: true,
    modelCalls: 0,
    stopReason: 'finished',
    policy: null,
    createdAt: new Date(created).toISOString(),
    startedAt: new Date(created + 1_000).toISOString(),
    finishedAt: new Date(created + 61_000).toISOString(),
    ...over,
  };
}
function counts(): RunCounts {
  const byStatus = { queued: 0, running: 0, waiting_human: 0, paused: 0, succeeded: 2, failed: 0, cancelled: 0 };
  return { total: 2, live: 0, byStatus, costUsd: null, costKnown: true };
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

function mount(width: number, path: string, responses: Record<string, unknown>) {
  restore = mockViewport(width);
  const host = createTestPlatformHost({ permissions: ['runs:read', 'runs:write', 'runs:delete', 'tasks:read'], responses: { 'GET /runs/counts': counts(), 'GET /tasks': [], ...responses } });
  return render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/runs" element={<RunList showTaskColumn />} />
            <Route path="/runs/:id" element={<RunDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
}

describe('what a run is called', () => {
  it('is its title; without one the task name; without a task the start of the goal, masked and cut at a word', () => {
    expect(runLabel({ title: 'Text Valeria: feel better soon', goal: LONG, taskName: 'Send a Text Message' })).toBe('Text Valeria: feel better soon');
    expect(runLabel({ title: '', goal: LONG, taskName: 'Send a Text Message' })).toBe('Send a Text Message');
    expect(runLabel({ goal: LONG }, 'Named by the page')).toBe('Named by the page');
    const cut = runLabel({ title: '  ', goal: LONG });
    expect(cut.length).toBeLessThanOrEqual(80);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut).not.toMatch(/[⟦⟧]/u);
    expect(goalExcerpt('Call 415 555 0134 about the bill')).not.toContain('415 555 0134');
    expect(goalExcerpt('Short goal')).toBe('Short goal');
  });

  it('in a list, where the task is beside it, is the title or the start of the goal, never the task name', () => {
    expect(runRowLabel({ title: 'Text Valeria', goal: LONG, taskName: 'Send a Text Message' })).toBe('Text Valeria');
    expect(runRowLabel({ title: '', goal: LONG, taskName: 'Send a Text Message' })).toMatch(/^Using Google Messages/);
    expect(runRowLabel({ title: '', goal: LONG }).length).toBeLessThanOrEqual(160);
  });
});

describe('the Runs list', () => {
  const items = [run(1, { title: 'Text Valeria: feel better soon', goal: LONG, taskId: TASK_ID, taskName: 'Send a Text Message' }), run(2, { goal: LONG })];

  it('a card leads with the title and does not carry the goal; a run without a title shows the start of its goal', async () => {
    mount(390, '/runs', { 'GET /runs': { items, nextCursor: null } });
    const titled = await screen.findByTestId(`run-row-${uuid(1)}`);
    expect(within(titled).getByTestId('run-label')).toHaveTextContent('Text Valeria: feel better soon');
    expect(titled).not.toHaveTextContent('Read each screen once');
    expect(titled).toHaveTextContent('Send a Text Message');
    const plain = screen.getByTestId(`run-row-${uuid(2)}`);
    expect(within(plain).getByTestId('run-label').textContent).toMatch(/^Using Google Messages.*…$/);
    expect(within(plain).getByTestId('run-label').textContent!.length).toBeLessThanOrEqual(160);
    expect(screen.getByRole('button', { name: 'Actions for Text Valeria: feel better soon' })).toBeInTheDocument();
  });

  it('the table has a Run column with the title and the task under it', async () => {
    mount(1440, '/runs', { 'GET /runs': { items, nextCursor: null } });
    const cell = await screen.findByTestId(`run-row-${uuid(1)}`);
    expect(screen.getByRole('columnheader', { name: 'Run' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Goal' })).toBeNull();
    expect(within(cell).getByTestId('run-label')).toHaveTextContent('Text Valeria: feel better soon');
    expect(within(cell).getByRole('link', { name: 'Send a Text Message' })).toHaveAttribute('href', `/tasks/${TASK_ID}`);
  });
});

describe('the run page', () => {
  const page = (over: Partial<RunListItem>, width = 390) => mount(width, `/runs/${uuid(1)}`, { [`GET /runs/${uuid(1)}`]: { ...run(1, over), steps: [] }, [`GET /tasks/${TASK_ID}`]: { name: 'Send a Text Message' } });

  it('is headed by the title, with the whole goal in its own section below', async () => {
    page({ title: 'Text Valeria: feel better soon', goal: LONG, taskId: TASK_ID });
    expect(await screen.findByRole('heading', { level: 1, name: 'Text Valeria: feel better soon' })).toBeInTheDocument();
    const goal = screen.getByRole('region', { name: 'Goal' });
    expect(within(goal).getByTestId('run-goal')).toHaveTextContent('Read each screen once before acting.');
    // The goal is not the heading any more.
    expect(screen.getByRole('heading', { level: 1 }).textContent!.length).toBeLessThan(60);
    fireEvent.click(within(goal).getByRole('button', { name: 'Show more' }));
    expect(within(goal).getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
    // One way back to the task: the header's link.
    expect(screen.getAllByRole('link', { name: /Send a Text Message/ })).toHaveLength(1);
  });

  it("without a title is headed by the task's name, and without a task by the start of the goal", async () => {
    const first = page({ goal: LONG, taskId: TASK_ID });
    expect(await screen.findByRole('heading', { level: 1, name: 'Send a Text Message' })).toBeInTheDocument();
    first.unmount();
    restore?.();
    page({ goal: LONG });
    const heading = await screen.findByRole('heading', { level: 1 });
    expect(heading.textContent).toMatch(/^Using Google Messages.*…$/);
    expect(heading.textContent!.length).toBeLessThanOrEqual(80);
  });

  it('masks the goal it shows, as before', async () => {
    page({ title: 'Call about the bill', goal: 'Call 415 555 0134 about the bill' });
    expect(await screen.findByTestId('run-goal')).not.toHaveTextContent('415 555 0134');
  });
});

describe('the goal section', () => {
  it('offers no button for a short goal', () => {
    render(<RunGoal goal="Check my electricity bill" />);
    expect(screen.getByTestId('run-goal')).toHaveTextContent('Check my electricity bill');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
