// The decision model's settings pages (E62.15, #1412): the administrator's page (switch, backend, model, key status, Test with a code and
// the latency only, no switch-on without a key) and the user's page (switch, default way of running only while it is on, hidden while
// the administrator's switch is off), and the `decisionModel` feature that hides the user's card.
import { configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';
import { describe, expect, it, vi } from 'vitest';

import { ADMIN_SECTIONS } from '../config/adminSections';
import { USER_SETTINGS_SECTIONS } from '../config/userSettingsSections';
import { DecisionModelStatusProvider, useDecisionModelFeature } from '../decisionModel/DecisionModelStatusProvider';
import { DecisionModelAdminPage } from '../pages/DecisionModelAdminPage';
import { DecisionModelSettingsPage } from '../pages/DecisionModelSettingsPage';
import { ConfirmProvider } from '../ui';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const BACKENDS = [{ id: 'openai', label: 'OpenAI Decisions', models: [{ id: 'gpt-6-luna', label: 'GPT-6 Luna (decision model)' }], defaultModel: 'gpt-6-luna', keyProvider: 'openai', keySource: 'ai_provider', keyRequired: true, settings: [] }];
const ADMIN = { enabled: false, backend: 'openai', model: 'gpt-6-luna', keyPresent: true, backends: BACKENDS };
// E62.6 (#1401): the Jev-format backends, each showing only the fields it needs.
const JEV_BACKENDS = [
  { ...BACKENDS[0], keySource: 'ai_provider', keyRequired: true, settings: [] },
  { id: 'cloudflare-clef', label: 'Cloudflare Clef (Workers AI)', models: [{ id: 'clef-flash', label: 'Clef-Flash' }, { id: 'clef', label: 'Clef' }], defaultModel: 'clef-flash', keyProvider: 'cloudflare_clef', keySource: 'service_credential', keyRequired: true, settings: ['cloudflareAccountId'] },
  { id: 'typesafe-jev', label: 'TypeSafe Jev', models: [{ id: 'jev-1.14.0', label: 'Jev 1.14.0 (pinned)' }], defaultModel: 'jev-1.14.0', keyProvider: 'typesafe_jev', keySource: 'service_credential', keyRequired: true, settings: [] },
  { id: 'jev-self-hosted', label: 'Self-hosted (Jev format)', models: [{ id: 'clef-flash', label: 'Clef-Flash' }], defaultModel: 'clef-flash', keyProvider: 'jev_self_hosted', keySource: 'service_credential', keyRequired: false, settings: ['selfHostedBaseUrl'] },
];
const JEV_ADMIN = { ...ADMIN, backends: JEV_BACKENDS, configured: true, cloudflareAccountId: '', selfHostedBaseUrl: '', selfHostedPrivate: false };

function renderAdmin(stored: Record<string, unknown> = {}, test: unknown = { ok: true, code: 'ok', latencyMs: 152, backend: 'openai', model: 'gpt-6-luna' }, keys: unknown[] = []) {
  const current = { ...ADMIN, ...stored };
  const host = createTestPlatformHost({
    permissions: ['system_settings:read', 'system_settings:write', 'user_settings:read'],
    responses: {
      'GET /admin/decision-model': current,
      'PUT /admin/decision-model': (r: TestApiRequest) => ({ ...current, ...(r.body as object) }),
      'POST /admin/decision-model/test': test,
      'GET /me/decision-model': { adminEnabled: false, available: false, enabled: false, defaultMode: 'standard' },
      'GET /service-credentials': keys,
      'PUT /service-credentials/admin/decision_model/cloudflare_clef': null,
    },
  });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter>
          <DecisionModelStatusProvider>
            <DecisionModelAdminPage />
          </DecisionModelStatusProvider>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}

function renderUser(me: Record<string, unknown>) {
  let current = { adminEnabled: true, available: true, enabled: false, defaultMode: 'standard', ...me };
  const host = createTestPlatformHost({
    permissions: ['user_settings:read', 'user_settings:write'],
    responses: {
      'GET /me/decision-model': () => current,
      'PUT /me/decision-model': (r: TestApiRequest) => {
        current = { ...current, ...(r.body as object) };
        return current;
      },
    },
  });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter>
          <DecisionModelStatusProvider>
            <DecisionModelSettingsPage />
          </DecisionModelStatusProvider>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}
const bodies = (host: { requests: TestApiRequest[] }, method: string, path: string) => host.requests.filter((r) => r.method === method && r.path === path).map((r) => r.body);

describe('Administration → Settings → Decision model', () => {
  it('shows a Jev-format backend\'s own fields only when it is chosen, and saves the key write-only', async () => {
    const host = renderAdmin(JEV_ADMIN, { ok: true, code: 'ok', latencyMs: 90, backend: 'cloudflare-clef', model: 'clef-flash' });
    await screen.findByRole('switch', { name: 'Enable decision model (experimental)' });
    expect(screen.queryByTestId('dm-cloudflare-account')).toBeNull();
    expect(screen.queryByTestId('dm-self-hosted-url')).toBeNull();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Backend' }));
    fireEvent.click(within(await screen.findByRole('listbox')).getByText('Cloudflare Clef (Workers AI)'));
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('Clef-Flash');
    fireEvent.change(screen.getByTestId('dm-cloudflare-account'), { target: { value: '0123456789ABCDEF0123456789abcdef' } });
    expect(screen.queryByTestId('dm-self-hosted-url')).toBeNull();
    expect(screen.getByTestId('dm-key-status')).toHaveTextContent('No key yet');
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'cf-token-value-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(bodies(host, 'PUT', '/service-credentials/admin/decision_model/cloudflare_clef')).toEqual([{ value: 'cf-token-value-123' }]));
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    await waitFor(() => expect(bodies(host, 'POST', '/admin/decision-model/test')).toEqual([{ backend: 'cloudflare-clef', model: 'clef-flash', cloudflareAccountId: '0123456789abcdef0123456789abcdef' }]));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies(host, 'PUT', '/admin/decision-model')).toEqual([{ backend: 'cloudflare-clef', model: 'clef-flash', cloudflareAccountId: '0123456789abcdef0123456789abcdef' }]));
  });

  it('shows the self-hosted address and its private-network switch, and a key as optional', async () => {
    renderAdmin({ ...JEV_ADMIN, backend: 'jev-self-hosted', model: 'clef-flash' }, undefined, [{ service: 'decision_model', name: 'jev_self_hosted', tiers: { user: { set: false }, organization: { set: false }, system: { set: false } } }]);
    expect(await screen.findByTestId('dm-self-hosted-url')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /on my private network/ })).not.toBeChecked();
    expect(screen.queryByTestId('dm-cloudflare-account')).toBeNull();
    expect(screen.getByTestId('dm-key-status')).toHaveTextContent('No key (optional)');
  });

  it('reads a Jev-format key as set from the service credentials list, never a value', async () => {
    renderAdmin({ ...JEV_ADMIN, backend: 'typesafe-jev', model: 'jev-1.14.0' }, undefined, [{ service: 'decision_model', name: 'typesafe_jev', tiers: { user: { set: false }, organization: { set: false }, system: { set: true } } }]);
    expect(await screen.findByTestId('dm-key-status')).toHaveTextContent('Key set');
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
  });

  it('shows the switch off, OpenAI Decisions with its model, and the key', async () => {
    renderAdmin();
    expect(await screen.findByRole('switch', { name: 'Enable decision model (experimental)' })).not.toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Backend' })).toHaveTextContent('OpenAI Decisions');
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('GPT-6 Luna (decision model)');
    expect(screen.getByTestId('dm-key-status')).toHaveTextContent(/Key set/);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('turns it on and saves only what changed', async () => {
    const host = renderAdmin();
    fireEvent.click(await screen.findByRole('switch', { name: 'Enable decision model (experimental)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies(host, 'PUT', '/admin/decision-model')).toEqual([{ enabled: true }]));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
  });

  it('says there is no key, links to Organization keys and keeps the switch off', async () => {
    renderAdmin({ keyPresent: false });
    const status = await screen.findByTestId('dm-key-status');
    expect(status).toHaveTextContent('No OpenAI key yet');
    expect(within(status).getByRole('link', { name: 'Add one in Organization keys' })).toHaveAttribute('href', '/admin/settings/ai/organization-keys');
    expect(screen.getByRole('switch', { name: 'Enable decision model (experimental)' })).toBeDisabled();
  });

  it('lets a switch already on be turned off without a key (the kill switch)', async () => {
    const host = renderAdmin({ enabled: true, keyPresent: false });
    const sw = await screen.findByRole('switch', { name: 'Enable decision model (experimental)' });
    expect(sw).toBeEnabled();
    fireEvent.click(sw);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies(host, 'PUT', '/admin/decision-model')).toEqual([{ enabled: false }]));
  });

  it('tests the backend and shows pass or fail, the code and the latency only', async () => {
    const host = renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
    const result = await screen.findByTestId('dm-test-result');
    expect(result).toHaveTextContent('Pass');
    expect(result).toHaveTextContent('ok');
    expect(result).toHaveTextContent('152 ms');
    expect(bodies(host, 'POST', '/admin/decision-model/test')).toEqual([{ backend: 'openai', model: 'gpt-6-luna' }]);
  });

  it('shows a failed test with its code', async () => {
    renderAdmin({}, { ok: false, code: 'not_available', latencyMs: 0, backend: 'openai', model: 'gpt-6-luna' });
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
    const result = await screen.findByTestId('dm-test-result');
    expect(result).toHaveTextContent('Fail');
    expect(result).toHaveTextContent('not_available');
    expect(result).toHaveTextContent('0 ms');
  });
});

describe('Settings → Decision model', () => {
  it('is off by default and shows the default way of running only once it is on', async () => {
    const host = renderUser({});
    const sw = await screen.findByRole('switch', { name: 'Use the decision model' });
    expect(sw).not.toBeChecked();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    fireEvent.click(sw);
    await waitFor(() => expect(bodies(host, 'PUT', '/me/decision-model')).toEqual([{ enabled: true }]));
    const group = await screen.findByRole('radiogroup', { name: 'Default way of running' });
    expect(within(group).getByRole('radio', { name: /^Standard/ })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: /^Compare/ }));
    await waitFor(() => expect(bodies(host, 'PUT', '/me/decision-model')).toEqual([{ enabled: true }, { defaultMode: 'compare' }]));
  });

  it('shows nothing to change while the administrator switch is off', async () => {
    renderUser({ adminEnabled: false, available: false, enabled: true, defaultMode: 'compare' });
    expect(await screen.findByTestId('dm-admin-off')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
  });

  it('warns that runs stay Standard while the backend has no key', async () => {
    renderUser({ available: false, enabled: true });
    expect(await screen.findByText(/it has no key/)).toBeInTheDocument();
  });
});

describe('the decisionModel feature and cards', () => {
  function Probe() {
    return <span data-testid="feature">{useDecisionModelFeature() ? 'on' : 'off'}</span>;
  }
  const probe = async (me: unknown) => {
    const host = createTestPlatformHost({ permissions: ['user_settings:read'], responses: { 'GET /me/decision-model': me } });
    render(
      <PlatformHostProvider host={host}>
        <DecisionModelStatusProvider>
          <Probe />
        </DecisionModelStatusProvider>
      </PlatformHostProvider>,
    );
    await waitFor(() => expect(host.requests.some((r) => r.path === '/me/decision-model')).toBe(true));
  };

  it('is on only while the administrator switch is on', async () => {
    await probe({ adminEnabled: true, available: false, enabled: false, defaultMode: 'standard' });
    await waitFor(() => expect(screen.getByTestId('feature')).toHaveTextContent('on'));
  });

  it('is off while the administrator switch is off', async () => {
    await probe({ adminEnabled: false, available: false, enabled: true, defaultMode: 'compare' });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('feature')).toHaveTextContent('off');
  });

  it('declares the user card behind the feature and the admin card behind the route permission', () => {
    const user = USER_SETTINGS_SECTIONS.flatMap((s) => s.cards).find((c) => c.path === '/settings/decision-model');
    expect(user).toMatchObject({ permission: 'user_settings:read', feature: 'decisionModel' });
    const admin = ADMIN_SECTIONS.flatMap((s) => s.cards).find((c) => c.path === '/admin/settings/decision-model');
    expect(admin).toMatchObject({ permission: 'system_settings:read' });
  });
});
