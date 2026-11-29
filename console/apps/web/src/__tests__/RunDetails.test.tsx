// The run page's Details section (E55.6, #1119): on a phone or a tablet the secondary facts are behind one header,
// closed by default; what must not be missed stays outside it; on a desktop the page is as it was.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost } from '@marinoscar/platform-web/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { RunDetails, counted } from '../components/RunDetails';
import { RunDetailPage } from '../pages/RunDetailPage';
import type { Run } from '../types/runs';
import { ConfirmProvider } from '../ui';
import { mockViewport } from './matchMedia';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
const at = '2026-11-28T12:00:00.000Z';
const RUN = {
  id: ID,
  taskId: null,
  status: 'succeeded',
  trigger: 'manual',
  goal: 'Pay the water bill',
  title: 'Pay the water bill',
  profile: 'default',
  result: 'Paid.',
  error: null,
  cancelRequested: false,
  stepCount: 3,
  costUsd: 0,
  costKnown: true,
  modelCalls: 0,
  stopReason: 'finished',
  createdAt: at,
  startedAt: at,
  finishedAt: at,
  steps: [],
  policy: { id: 'builtin:balanced', name: 'Balanced', version: 1, source: 'user_default', builtin: true },
  memories: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001', label: 'My partner', status: 'active' }],
  skills: [{ id: 'cccccccc-cccc-4ccc-8ccc-000000000001', name: 'Utility sites', archived: false }],
  traceId: '0af7651916cd43dd8448eb211c80319c',
  usedSavedCards: [{ provider: 'vault', itemName: 'Visa', brand: 'Visa', last4: '4242', merchant: 'water.example.test', origin: 'https://water.example.test', currency: 'USD', declaredAmount: '18.00', confirmedAmount: '24.99', mismatch: true, at }],
} as unknown as Run;

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});
function page(width: number, run: Run = RUN) {
  restore = mockViewport(width);
  const host = createTestPlatformHost({ permissions: ['runs:read', 'runs:write', 'runs:delete', 'tasks:read'], responses: { [`GET /runs/${ID}`]: run } });
  return render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[`/runs/${ID}`]}>
          <Routes>
            <Route path="/runs/:id" element={<RunDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
}

describe('the run page: Details', () => {
  for (const width of [390, 768]) {
    it(`at ${width} px the secondary facts are behind Details, closed, and open with one press`, async () => {
      page(width);
      const details = await screen.findByRole('region', { name: 'Details' });
      const header = within(details).getByRole('button', { name: /Details/ });
      expect(header).toHaveAttribute('aria-expanded', 'false');
      // The header says what is inside.
      expect(header).toHaveTextContent('policy Balanced');
      expect(header).toHaveTextContent('1 memory');
      expect(header).toHaveTextContent('1 skill');
      expect(header).toHaveTextContent('trace id');
      // Inside, and not shown until it is opened.
      expect(within(details).getByText('My partner')).not.toBeVisible();
      fireEvent.click(header);
      expect(header).toHaveAttribute('aria-expanded', 'true');
      expect(within(details).getByText('My partner')).toBeVisible();
      expect(within(details).getByText('Utility sites')).toBeVisible();
    });
  }

  it('a card payment and its amount warning are outside Details, visible without opening anything', async () => {
    page(390);
    const details = await screen.findByRole('region', { name: 'Details' });
    const paid = screen.getByText(/Visa ending 4242/);
    expect(paid).toBeVisible();
    expect(details).not.toContainElement(paid);
    const warning = screen.getByText(/differs from/);
    expect(warning).toBeVisible();
    expect(details).not.toContainElement(warning);
  });

  it('on a desktop there is no Details section: the facts are on the page as before', async () => {
    page(1440);
    expect(await screen.findByText('My partner')).toBeVisible();
    expect(screen.getByText('Utility sites')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Details' })).toBeNull();
  });

  it('with nothing to hold, there is no Details header', async () => {
    page(390, { ...RUN, policy: null, memories: [], skills: [], traceId: null } as unknown as Run);
    expect(await screen.findByRole('heading', { level: 1, name: 'Pay the water bill' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Details' })).toBeNull();
  });
});

describe('RunDetails', () => {
  it('renders its children as they are when not folded, and counts with the right noun', () => {
    render(
      <RunDetails folded={false} contents={['policy Balanced']}>
        <p>inside</p>
      </RunDetails>,
    );
    expect(screen.getByText('inside')).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    expect(counted(1, 'memory', 'memories')).toBe('1 memory');
    expect(counted(2, 'memory', 'memories')).toBe('2 memories');
    expect(counted(3, 'skill')).toBe('3 skills');
  });
});
