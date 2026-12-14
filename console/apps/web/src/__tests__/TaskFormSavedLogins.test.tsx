// The task form and saved logins (E37.4, #593; E58.10, #1227): there is no saved-logins or identity switch (always on with a
// provider ready); the payment settings keep the saved-cards opt-in and the unattended-payments choice, disabled with the reason
// while saved logins cannot work; and what is sent.
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost } from '@marinoscar/platform-web/testing';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TaskCreatePage } from '../pages/TaskCreatePage';
import { TaskEditPage } from '../pages/TaskEditPage';
import { BUILTIN_CARDS_REASON, BUILTIN_IDENTITY_REASON, cardsReason, identityReason, unavailableReason } from '../secrets/useSavedLoginsAvailability';
import type { SecretsStatus, VaultStatus } from '../secrets/api';
import type { TaskWithSchedules } from '../taskForm/values';
import { ConfirmProvider, ToastHost, dismissToast } from '../ui';
import { mockViewport } from './matchMedia';
import { POLICY_READS } from './policyFixtures';

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 5_000 });

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const NEW_ID = '44444444-4444-4444-8444-444444444444';
const TASK: TaskWithSchedules = { id: TASK_ID, name: 'Check fare', goal: 'Find the cheapest fare', profile: 'default', hostId: null, hostFallback: true, allowedDomains: ['flights.example.test'], confirmRiskyActions: false, policyId: null, useSavedLogins: true, unattendedPayments: 'ask', summary: { schedules: [] } };

const VAULT: VaultStatus = {
  provider: 'vault', status: 'connected', configured: true, source: 'user', baseUrl: 'https://vault.example.test', clientId: 'hexactra', hasClientSecret: true, redirectUri: 'x', scopes: ['vault:items_read', 'vault:items_fill'], vaultUserId: 'v1', agentAccess: 'on', connectedAt: null, lastUsedAt: null, lastSuccessAt: null, lastErrorCode: null, connecting: false,
};
const status = (over: { vault?: Partial<VaultStatus>; deployment?: boolean; user?: boolean; active?: SecretsStatus['active'] } = {}): SecretsStatus => {
  const deployment = over.deployment ?? true;
  const user = over.user ?? true;
  return { agentUse: { deployment, user, effective: deployment && user }, ...(over.active ? { active: over.active } : {}), providers: { vault: { ...VAULT, ...over.vault } } };
};
/** An owner on the built-in store (E58.7, #1218): no Vault configured at all. */
const builtin = (over: { deployment?: boolean; user?: boolean } = {}): SecretsStatus => status({ ...over, vault: { status: 'not_configured', scopes: [] }, active: { provider: 'builtin', ready: true, identity: false, cards: false } });

const PERMS = ['tasks:read', 'tasks:write', 'runs:write', 'agent_policies:read', 'secrets:read'];

function mount(path: string, responses: Record<string, unknown> = {}, permissions: string[] = PERMS) {
  const host = createTestPlatformHost({
    permissions,
    responses: {
      ...POLICY_READS,
      'GET /fleet/hosts': [],
      'GET /secrets/status': status(),
      'GET /user-settings': {},
      'POST /tasks': { ...TASK, id: NEW_ID },
      [`GET /tasks/${TASK_ID}?include=summary`]: TASK,
      [`PATCH /tasks/${TASK_ID}`]: TASK,
      ...responses,
    },
  });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/tasks" element={<div>tasks list</div>} />
            <Route path="/tasks/new" element={<TaskCreatePage />} />
            <Route path="/tasks/:id/edit" element={<TaskEditPage />} />
            <Route path="/tasks/:id" element={<div>task page</div>} />
            <Route path="/settings/secrets" element={<div>secrets page</div>} />
          </Routes>
        </MemoryRouter>
        <ToastHost />
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  const sent = (method: string, at: string) => host.requests.filter((r) => r.method === method && r.path === at);
  return { host, sent };
}

const save = () => screen.getByRole('button', { name: 'Save' });
const type = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const fill = async () => {
  await screen.findByRole('form', { name: 'New task' });
  type(/^Name/, 'Miles');
  type(/^Goal/, 'Check my miles');
};
const cards = () => screen.getByRole('switch', { name: 'Also pay with my saved cards' });

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  dismissToast();
  cleanup();
});

describe('the reasons', () => {
  it('names the first thing that is missing, in order; the owner has no switch of their own (E58.10)', () => {
    expect(unavailableReason(status(), true)).toBeNull();
    expect(unavailableReason(null, false)?.reason).toMatch(/not available to your account/);
    expect(unavailableReason(null, true)?.reason).toMatch(/could not be checked/);
    expect(unavailableReason(status({ deployment: false, vault: { status: 'disconnected' } }), true)?.reason).toMatch(/administrator has turned off/);
    expect(unavailableReason(status({ vault: { status: 'not_configured' } }), true)).toEqual({ reason: 'Connect a secrets provider first.', fixTo: '/settings/secrets' });
    expect(unavailableReason(status({ vault: { status: 'needs_reconnect' } }), true)?.reason).toBe('Connect a secrets provider first.');
    // A stored user switch from an older console is ignored.
    expect(unavailableReason(status({ user: false }), true)).toBeNull();
  });

  it('the Vault, reported as the active provider by the server: the same reasons as before (E58.7)', () => {
    const vault = (v: Partial<VaultStatus>, ready: boolean, scopes = false) => status({ vault: v, active: { provider: 'vault', ready, identity: scopes, cards: scopes } });
    expect(unavailableReason(vault({}, true), true)).toBeNull();
    expect(unavailableReason(vault({ status: 'not_configured' }, false), true)).toEqual({ reason: 'Connect a secrets provider first.', fixTo: '/settings/secrets' });
    expect(identityReason(vault({}, true))).toMatch(/Allow .Let the agent fill identity details. on the Saved logins page first/);
    expect(cardsReason(vault({}, true))).toMatch(/Allow .Let the agent pay with a saved card. on the Saved logins page first/);
    expect(identityReason(vault({}, true, true))).toBeNull();
    expect(cardsReason(vault({}, true, true))).toBeNull();
    // An older server without `active`: read from the Vault's own status, as before.
    expect(identityReason(status({ vault: { scopes: ['vault:identity_read', 'vault:identity_fill'] } }))).toBeNull();
    expect(cardsReason(status())).toMatch(/Allow/);
  });

  it('the built-in store: ready with no Vault; only the deployment switch can stop it; identity and cards say why (E58.7)', () => {
    expect(unavailableReason(builtin(), true)).toBeNull();
    expect(unavailableReason(builtin({ deployment: false }), true)?.reason).toMatch(/administrator has turned off/);
    expect(unavailableReason(builtin({ user: false }), true)).toBeNull();
    expect(identityReason(builtin())).toBe(BUILTIN_IDENTITY_REASON);
    expect(cardsReason(builtin())).toBe(BUILTIN_CARDS_REASON);
  });
});

describe('no saved-logins switch (E58.10)', () => {
  it('the form has no saved-logins or identity switch and no "Saved logins" section; a new task sends neither field', async () => {
    const { sent, host } = mount('/tasks/new');
    await fill();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Ask me' })).toBeEnabled());
    expect(screen.queryByRole('switch', { name: /saved logins/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: /identity details/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Saved logins/ })).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Ask me' })).toBeChecked();
    // The owner's old "default for new tasks" setting is not read any more.
    expect(host.requests.some((r) => r.path === '/user-settings')).toBe(false);
    fireEvent.click(save());
    await screen.findByText('task page');
    const body = sent('POST', '/tasks')[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ useSavedCards: false, unattendedPayments: 'ask' });
    expect(body).not.toHaveProperty('useSavedLogins');
    expect(body).not.toHaveProperty('useSavedIdentity');
  });
});

describe('the payment settings', () => {
  it.each([
    ['no provider is connected', status({ vault: { status: 'not_configured' } }), 'Connect a secrets provider first.'],
    ['the provider needs reconnecting', status({ vault: { status: 'needs_reconnect' } }), 'Connect a secrets provider first.'],
    ['the administrator has it off', status({ deployment: false }), 'An administrator has turned off saved logins for this deployment.'],
  ])('the cards switch and the unattended choice are disabled with a reason when %s', async (_why, s, reason) => {
    mount('/tasks/new', { 'GET /secrets/status': s });
    await screen.findByRole('form', { name: 'New task' });
    await waitFor(() => expect(screen.getByTestId('saved-cards-help')).toHaveTextContent(reason));
    expect(cards()).toBeDisabled();
    expect(cards()).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'Go ahead' })).toBeDisabled();
  });

  it('built-in store owner (E58.7): the payment choice works; cards say the store keeps logins only, with a link', async () => {
    mount('/tasks/new', { 'GET /secrets/status': builtin() });
    await fill();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Go ahead' })).toBeEnabled());
    const help = screen.getByTestId('saved-cards-help');
    expect(help).toHaveTextContent(BUILTIN_CARDS_REASON);
    expect(within(help).getByRole('link', { name: 'Open Secrets' })).toHaveAttribute('href', '/settings/secrets');
    expect(cards()).toBeDisabled();
  });

  it('links the reason to the Saved logins page where it can be fixed', async () => {
    mount('/tasks/new', { 'GET /secrets/status': status({ vault: { status: 'not_configured' } }) });
    const help = await screen.findByTestId('saved-cards-help');
    await waitFor(() => expect(within(help).getByRole('link', { name: 'Open Secrets' })).toHaveAttribute('href', '/settings/secrets'));
  });

  it('without secrets:read: disabled, "not available to your account", and nothing is fetched', async () => {
    const { host } = mount('/tasks/new', {}, ['tasks:read', 'tasks:write', 'agent_policies:read']);
    await screen.findByRole('form', { name: 'New task' });
    await waitFor(() => expect(cards()).toBeDisabled());
    expect(screen.getByTestId('saved-cards-help')).toHaveTextContent('not available to your account');
    expect(host.requests.some((r) => r.path === '/secrets/status')).toBe(false);
  });

  it('"Go ahead" for payments shows a warning and is sent; the default explains the safe behaviour', async () => {
    restore = mockViewport(390);
    const { sent } = mount('/tasks/new');
    await fill();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Ask me' })).toBeEnabled());
    expect(screen.getByTestId('unattended-help')).toHaveTextContent(/still stops and asks in your Inbox before it pays/);
    expect(screen.queryByText(/lets this task spend money unattended/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Go ahead' }));
    expect(screen.getByText(/lets this task spend money unattended/)).toBeInTheDocument();
    expect(screen.getByTestId('unattended-help')).toHaveTextContent(/pay without asking, while you are not there/);
    fireEvent.click(save());
    await screen.findByText('task page');
    expect(sent('POST', '/tasks')[0]!.body).toMatchObject({ unattendedPayments: 'allow' });
  });

  it('editing: a saved task shows its choices and a change patches only that field', async () => {
    const { sent } = mount(`/tasks/${TASK_ID}/edit`, { [`GET /tasks/${TASK_ID}?include=summary`]: { ...TASK, unattendedPayments: 'ask' } });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Ask me' })).toBeChecked());
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Go ahead' })).toBeEnabled());
    fireEvent.click(screen.getByRole('radio', { name: 'Go ahead' }));
    fireEvent.click(save());
    await screen.findByText('task page');
    expect(sent('PATCH', `/tasks/${TASK_ID}`).map((r) => r.body)).toEqual([{ unattendedPayments: 'allow' }]);
  });
});
