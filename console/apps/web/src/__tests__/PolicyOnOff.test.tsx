// Turning an agent policy off (#1453): the switch on the Agent policies page,
// and the pickers that offer only the policies that are on (plus the item's
// own choice, marked "(off)").
import { configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestApiError, createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';
import { vi } from 'vitest';

import { ChatOptions } from '../components/ChatOptions';
import { AgentPoliciesPage } from '../pages/AgentPoliciesPage';
import { pickerPolicies } from '../policies/format';
import { PolicySelect } from '../policies/PolicySelect';
import { RunWithMenu } from '../policies/RunWithButton';
import type { AgentPolicy } from '../policies/types';
import type { PolicyCatalog } from '../policies/usePolicyCatalog';
import { ConfirmProvider } from '../ui';
import { BALANCED, ECONOMY, OWN, OWN_ID, POLICY_READS, THOROUGH, UNLIMITED } from './policyFixtures';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const OFF_POLICIES: AgentPolicy[] = [{ ...ECONOMY, enabled: false }, { ...BALANCED, enabled: true }, THOROUGH, UNLIMITED, { ...OWN, enabled: false }];
const catalogOf = (policies: AgentPolicy[]): Pick<PolicyCatalog, 'policies' | 'defaultId' | 'byId'> => ({
  policies,
  defaultId: 'builtin:balanced',
  byId: (id) => (id ? policies.find((p) => p.id === id) : undefined),
});

function renderPage(host: ReturnType<typeof createTestPlatformHost>) {
  return render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={['/settings/agent-policies']}>
          <Routes>
            <Route path="/settings/agent-policies" element={<AgentPoliciesPage />} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
}

describe('the Agent policies page switch (#1453)', () => {
  it('has a switch per policy, built-ins included; the default is always on and says why', async () => {
    renderPage(createTestPlatformHost({ permissions: ['agent_policies:read', 'agent_policies:write'], responses: { ...POLICY_READS, 'GET /agent-policies': OFF_POLICIES } }));
    const balanced = await screen.findByRole('listitem', { name: 'Policy Balanced' });
    const defaultSwitch = within(balanced).getByRole('switch', { name: 'Offer Balanced in chat and tasks' });
    expect(defaultSwitch).toBeChecked();
    expect(defaultSwitch).toBeDisabled();
    expect(within(balanced).getByText('Always on: your default')).toBeInTheDocument();
    const economy = within(screen.getByRole('listitem', { name: 'Policy Economy' })).getByRole('switch', { name: 'Offer Economy in chat and tasks' });
    expect(economy).not.toBeChecked();
    expect(economy).toBeEnabled();
    expect(within(screen.getByRole('listitem', { name: 'Policy Careful shopping' })).getByRole('switch')).not.toBeChecked();
    expect(within(screen.getByRole('listitem', { name: 'Policy Thorough' })).getByRole('switch')).toBeChecked();
  });

  it('turns a policy off and on with PUT /agent-policies/:id/enabled', async () => {
    const host = createTestPlatformHost({
      permissions: ['agent_policies:read', 'agent_policies:write'],
      responses: {
        ...POLICY_READS,
        'PUT /agent-policies/builtin:thorough/enabled': (r: TestApiRequest) => ({ ...THOROUGH, enabled: (r.body as { enabled: boolean }).enabled }),
        [`PUT /agent-policies/${OWN_ID}/enabled`]: (r: TestApiRequest) => ({ ...OWN, enabled: (r.body as { enabled: boolean }).enabled }),
      },
    });
    renderPage(host);
    const thorough = await screen.findByRole('listitem', { name: 'Policy Thorough' });
    fireEvent.click(within(thorough).getByRole('switch', { name: 'Offer Thorough in chat and tasks' }));
    await screen.findByText(/"Thorough" is off: the chat, tasks, New run and schedules no longer offer it/);
    expect([...host.requests].reverse().find((r) => r.method === 'PUT')).toMatchObject({ path: '/agent-policies/builtin:thorough/enabled', body: { enabled: false } });
  });

  it('shows the server refusal (409 POLICY_IS_DEFAULT)', async () => {
    const host = createTestPlatformHost({
      permissions: ['agent_policies:read', 'agent_policies:write'],
      responses: { ...POLICY_READS, 'PUT /agent-policies/builtin:economy/enabled': () => { throw createTestApiError(409, 'This is your default policy: choose another default first', 'POLICY_IS_DEFAULT'); } },
    });
    renderPage(host);
    const economy = await screen.findByRole('listitem', { name: 'Policy Economy' });
    fireEvent.click(within(economy).getByRole('switch'));
    await screen.findByText('This is your default policy: choose another default first');
  });

  it('a reader sees no switch', async () => {
    renderPage(createTestPlatformHost({ permissions: ['agent_policies:read'], responses: POLICY_READS }));
    await screen.findByRole('listitem', { name: 'Policy Balanced' });
    expect(screen.queryByRole('switch', { name: /Offer/ })).not.toBeInTheDocument();
  });
});

describe('the pickers offer only the policies that are on (#1453)', () => {
  it('pickerPolicies keeps the current choice even when it is off; absent enabled means on', () => {
    expect(pickerPolicies(OFF_POLICIES, null).map((p) => p.id)).toEqual(['builtin:balanced', 'builtin:thorough', 'builtin:unlimited']);
    expect(pickerPolicies(OFF_POLICIES, OWN_ID).map((p) => p.id)).toEqual(['builtin:balanced', 'builtin:thorough', 'builtin:unlimited', OWN_ID]);
  });

  it('PolicySelect (task form, schedule editor, New run, chat settings) hides off policies and marks the chosen one "(off)"', async () => {
    const onChange = vi.fn();
    render(
      <MemoryRouter>
        <PolicySelect catalog={catalogOf(OFF_POLICIES)} value={OWN_ID} onChange={onChange} />
      </MemoryRouter>,
    );
    const select = screen.getByRole('combobox', { name: 'Policy' });
    expect(select).toHaveTextContent('Careful shopping (off)');
    fireEvent.mouseDown(select);
    const options = (await screen.findAllByRole('option')).map((o) => o.textContent);
    expect(options).toEqual(['Default (Balanced)', 'Built-in', 'Balanced', 'Thorough', 'Unlimited', 'Your policies', 'Careful shopping (off)']);
    // The off choice can be kept or changed.
    fireEvent.click(screen.getByRole('option', { name: 'Thorough' }));
    expect(onChange).toHaveBeenCalledWith('builtin:thorough');
  });

  it('PolicySelect without an off choice lists no off policy at all', async () => {
    render(
      <MemoryRouter>
        <PolicySelect catalog={catalogOf(OFF_POLICIES)} value={null} onChange={vi.fn()} />
      </MemoryRouter>,
    );
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Policy' }));
    const options = (await screen.findAllByRole('option')).map((o) => o.textContent);
    expect(options).not.toContain('Economy');
    expect(options.some((o) => o?.includes('Careful shopping'))).toBe(false);
  });

  it("the chat's policy list hides off policies and keeps the chat's own choice, marked (off)", async () => {
    const platform = createTestPlatformHost({ permissions: ['agent_policies:read'], responses: { ...POLICY_READS, 'GET /agent-policies': OFF_POLICIES } });
    render(
      <PlatformHostProvider host={platform}>
        <MemoryRouter>
          <ChatOptions policyId="builtin:economy" hostId={null} hostFallback onChange={vi.fn()} />
        </MemoryRouter>
      </PlatformHostProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Chat options/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Agent policy\s*Economy/ }));
    const list = await screen.findByRole('list', { name: 'Agent policy' });
    await waitFor(() => expect(within(list).getByText('Economy (off)')).toBeInTheDocument());
    expect(within(list).getByText('Thorough')).toBeInTheDocument();
    expect(within(list).queryByText(/Careful shopping/)).not.toBeInTheDocument();
  });

  it('"Run with…" lists only the policies that are on, plus the task\'s usual one marked (off)', () => {
    render(<RunWithMenu anchorEl={document.body} onClose={vi.fn()} onChoose={vi.fn()} catalog={catalogOf(OFF_POLICIES)} usualId={OWN_ID} />);
    const items = screen.getAllByRole('menuitem').map((m) => m.textContent ?? '');
    expect(items.some((t) => t.startsWith('Economy'))).toBe(false);
    expect(items.some((t) => t.startsWith('Careful shopping (off) (usual)'))).toBe(true);
    expect(items.some((t) => t.startsWith('Thorough'))).toBe(true);
  });
});
