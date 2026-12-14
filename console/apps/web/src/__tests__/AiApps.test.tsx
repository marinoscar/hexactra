// Connected AI apps (#464): the "AI apps" list, an app's page (limits,
// pause, disconnect), the "Connect an AI app" guide and its preflight, and
// "Started by" on the runs list.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../live', () => ({ subscribeRun: () => () => undefined, openRunLiveStream: (_i: string, _m: unknown, close: (w: 'fallback') => void) => (queueMicrotask(() => close('fallback')), () => undefined), fetchRunScreenshot: async () => null }));

import { draftErrors, draftPatch, toDraft, type AppLimits, type AppPreflight, type ConnectedApp } from '../aiApps/types';
import { applyStartedBy, startedByValue } from '../components/RunFilterControls';
import { RunList } from '../components/RunList';
import { NO_FILTERS, apiFilter, filtersFromParams, filtersToParams, matchesFilters } from '../components/runFilters';
import { StartedByChip, appDisplayName, startedBy } from '../components/StartedByChip';
import { CONNECT_GUIDES, stepsFor } from '../content/connect-ai-apps';
import { ExternalAiAppsPage } from '../pages/AiAppCeilingsPage';
import { AiAppDetailPage } from '../pages/AiAppDetailPage';
import { AiAppsPage } from '../pages/AiAppsPage';
import { ConnectAiAppPage } from '../pages/ConnectAiAppPage';
import type { RunListItem } from '../types/runs';
import { USER_SETTINGS_SECTIONS } from '../config/userSettingsSections';
import { ConfirmProvider } from '../ui';
import { mockViewport } from './matchMedia';
import { BALANCED, ECONOMY } from './policyFixtures';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const CLIENT = 'aaaaaaaa-1111-4111-8111-111111111111';
const LIMITS: AppLimits = { policyId: null, allowedPolicyIds: [], allowedDomains: [], maxConcurrentRuns: 2, dailyRunLimit: 50, dailyCostLimitUsd: null, confirmPurchases: true, confirmSensitiveActions: true, allowSavedLogins: false, paused: false };
const APP: ConnectedApp = {
  clientId: CLIENT,
  grantId: 'bbbbbbbb-2222-4222-8222-222222222222',
  name: 'chatgpt.com',
  displayName: 'ChatGPT',
  selfName: 'ChatGPT',
  host: 'chatgpt.com',
  logoUri: null,
  verified: true,
  removed: false,
  connectedAt: '2026-11-01T10:00:00.000Z',
  lastUsedAt: '2026-11-17T10:00:00.000Z',
  scopes: [
    { id: 'runs:write', label: 'Delegate', consent: 'Give goals to your Hexactra agent, start and stop runs', risk: 'low' },
    { id: 'inbox:read', label: 'Inbox', consent: 'See questions your agent is waiting on', risk: 'low' },
    { id: 'inbox:write', label: 'Inbox', consent: 'Ask you questions and pass on answers', risk: 'low' },
    { id: 'browser:evaluate', label: 'JavaScript', consent: 'Run JavaScript in pages you are signed in to', risk: 'high' },
  ],
  limits: LIMITS,
  usage: { runs30d: 3, costUsd30d: 0.42, costKnown: true, lastRunAt: null, liveRuns: 0, runsToday: 1, costTodayUsd: 0.1 },
};
const PREFLIGHT_OK: AppPreflight = {
  mcpUrl: 'https://console.example.test/api/mcp',
  admin: false,
  ready: true,
  checks: [
    { id: 'oauth_enabled', status: 'pass', title: 'Sign-in for AI apps is on', detail: 'ok', fix: null },
    { id: 'public_url', status: 'pass', title: 'The console is on a public HTTPS address', detail: 'ok', fix: null },
    { id: 'well_known', status: 'pass', title: 'The sign-in documents answer from the internet', detail: 'ok', fix: null },
  ],
  clients: [
    { id: 'chatgpt', allowed: true, hosts: ['chatgpt.com'], detail: 'ChatGPT may connect.' },
    { id: 'claude', allowed: true, hosts: ['claude.ai'], detail: 'Claude may connect.' },
    { id: 'claude-code', allowed: true, hosts: ['loopback'], detail: 'ok' },
    { id: 'other', allowed: null, hosts: [], detail: 'ok' },
  ],
};

function Where() {
  const l = useLocation();
  return <div data-testid="where">{`${l.pathname}${l.search}`}</div>;
}

function renderAt(url: string, responses: Record<string, unknown>, permissions = ['connected_apps:read', 'connected_apps:write', 'runs:read', 'agent_policies:read']) {
  const host = createTestPlatformHost({ permissions, responses });
  const page = (el: ReactElement) => (
    <>
      {el}
      <Where />
    </>
  );
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/settings/ai-apps" element={page(<AiAppsPage />)} />
            <Route path="/settings/ai-apps/connect" element={page(<ConnectAiAppPage />)} />
            <Route path="/settings/ai-apps/:clientId" element={page(<AiAppDetailPage />)} />
            <Route path="/runs" element={page(<RunList showTaskColumn />)} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

const RUNS = { 'GET /runs': { items: [], nextCursor: null }, 'GET /runs/counts': { total: 0, live: 0, byStatus: { queued: 0, running: 0, waiting_human: 0, succeeded: 0, failed: 0, cancelled: 0 }, costUsd: null, costKnown: true } };
const POLICIES = { 'GET /agent-policies': [BALANCED, ECONOMY], 'GET /agent-policies/default': { policyId: BALANCED.id, explicit: false } };

describe('AI apps list', () => {
  it('lists apps: name, host, verified, scopes in words (high risk in warning), usage, and links to the guide', async () => {
    restore = mockViewport(1440);
    renderAt('/settings/ai-apps', { 'GET /connected-apps': [APP] });
    expect(await screen.findByText('ChatGPT')).toBeInTheDocument();
    expect(screen.getByTestId('app-verified')).toBeInTheDocument();
    const scopes = screen.getByTestId('app-scopes');
    // The two Inbox scopes show once; JavaScript is high risk.
    expect(within(scopes).getAllByText('Inbox')).toHaveLength(1);
    expect(within(scopes).getByLabelText('JavaScript (high risk)')).toHaveAttribute('data-risk', 'high');
    expect(screen.getByText('3 runs · $0.42')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Connect an AI app/ })[0]).toHaveAttribute('href', '/settings/ai-apps/connect');
    // E63.7 (#1500): AI apps is the one place; no link sends the owner to a second list of the same grants.
    expect(screen.queryByRole('link', { name: 'Connected apps' })).toBeNull();
  });

  it('the Paused switch patches only `paused`', async () => {
    restore = mockViewport(1440);
    const host = renderAt('/settings/ai-apps', { 'GET /connected-apps': [APP], [`PATCH /connected-apps/${CLIENT}/settings`]: (r: TestApiRequest) => ({ ...LIMITS, ...(r.body as object) }) });
    fireEvent.click(await screen.findByRole('switch', { name: 'Pause ChatGPT' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Pause ChatGPT' })).toBeChecked());
    expect(host.requests.find((r) => r.method === 'PATCH')).toMatchObject({ path: `/connected-apps/${CLIENT}/settings`, body: { paused: true } });
  });

  it('without connected_apps:write there is no switch', async () => {
    restore = mockViewport(1440);
    renderAt('/settings/ai-apps', { 'GET /connected-apps': [{ ...APP, limits: { ...LIMITS, paused: true } }] }, ['connected_apps:read']);
    expect(await screen.findByText('ChatGPT')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getAllByText('Paused').length).toBeGreaterThan(0);
  });

  it('empty: "No AI apps are connected" with the guide button', async () => {
    renderAt('/settings/ai-apps', { 'GET /connected-apps': [] });
    expect(await screen.findByText('No AI apps are connected')).toBeInTheDocument();
    expect(within(screen.getByRole('status')).getByRole('link', { name: /Connect an AI app/ })).toHaveAttribute('href', '/settings/ai-apps/connect');
  });
});

describe('an AI app\'s page', () => {
  const responses = (over: Record<string, unknown> = {}) => ({
    [`GET /connected-apps/${CLIENT}`]: APP,
    [`PATCH /connected-apps/${CLIENT}/settings`]: (r: TestApiRequest) => ({ ...LIMITS, ...(r.body as object) }),
    [`DELETE /oauth/grants/${APP.grantId}`]: null,
    'GET /connected-apps/activity': { items: [], nextCursor: null },
    ...POLICIES,
    ...RUNS,
    ...over,
  });

  it('Activity (#465): the app\'s own audit trail, scoped by clientId, with Load more', async () => {
    restore = mockViewport(1440);
    const row = (id: string, tool: string, outcome = 'ok') => ({ id, createdAt: '2026-11-18T09:00:00.000Z', userId: 'u', event: 'tool_call', credentialKind: 'oauth', clientId: CLIENT, clientName: 'chatgpt.com', tool, effect: 'write', runId: null, taskId: null, sessionId: null, questionId: null, outcome, errorCode: outcome === 'error' ? 'APP_RUN_LIMIT' : null, durationMs: 10, requestId: null, detail: tool === 'run_goal' ? { goal: 'Book a table' } : null });
    let page = 0;
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses({ 'GET /connected-apps/activity': () => (page++ === 0 ? { items: [row('r1', 'run_goal')], nextCursor: 'r1' } : { items: [row('r2', 'run_status', 'error')], nextCursor: null }) }));
    expect(await screen.findByRole('heading', { name: 'Activity' })).toBeInTheDocument();
    expect(await screen.findByText('run_goal: Book a table')).toBeInTheDocument();
    expect(host.requests.find((r) => r.path.startsWith('/connected-apps/activity'))!.path).toContain(`clientId=${CLIENT}`);
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('run_status')).toBeInTheDocument();
    expect(screen.getByText('Failed · APP_RUN_LIMIT')).toBeInTheDocument();
    expect(host.requests.filter((r) => r.path.startsWith('/connected-apps/activity')).at(-1)!.path).toContain('cursor=r1');
  });

  it('confirm sensitive actions (#465): on by default, saved as confirmSensitiveActions', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses());
    const toggle = await screen.findByRole('switch', { name: 'Ask me before its sensitive browser actions' });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(host.requests.find((r) => r.method === 'PATCH')).toMatchObject({ body: { confirmSensitiveActions: false } }));
  });

  it('saved logins (E37.3): off by default, saved as allowSavedLogins', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses());
    const toggle = await screen.findByRole('switch', { name: 'Let it sign in with my saved logins' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(host.requests.find((r) => r.method === 'PATCH')).toMatchObject({ body: { allowSavedLogins: true } }));
  });

  it('connections (E50.17): the switch shows the stored value, says new apps start on, and saves allowConnections', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses({ [`GET /connected-apps/${CLIENT}`]: { ...APP, limits: { ...LIMITS, allowConnections: true } } }));
    const toggle = await screen.findByRole('switch', { name: 'Let its runs use my connected accounts and tools' });
    expect(toggle).toBeChecked();
    expect(screen.getByTestId('app-connections-help')).toHaveTextContent('On by default for a new app');
    expect(screen.getByTestId('app-connections-help')).toHaveTextContent('An app you added before keeps the setting it had');
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(host.requests.find((r) => r.method === 'PATCH')).toMatchObject({ body: { allowConnections: false } }));
  });

  it('agent files (E57.24): on when the console says nothing, says the app itself never reads a file, and saves only allowFiles', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses());
    const toggle = await screen.findByRole('switch', { name: 'Let its runs use my agent files' });
    expect(toggle).toBeChecked();
    expect(screen.getByTestId('app-files-help')).toHaveTextContent('including files your other runs stored');
    expect(screen.getByTestId('app-files-help')).toHaveTextContent('The app itself can only list and delete files, never read one.');
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(host.requests.find((r) => r.method === 'PATCH')).toMatchObject({ body: { allowFiles: false } }));
    expect(Object.keys((host.requests.find((r) => r.method === 'PATCH')!.body ?? {}) as object)).toEqual(['allowFiles']);
  });

  it('phone calls (E64.21): off when the console says nothing, says why, and saves only allowCalls', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses());
    const toggle = await screen.findByRole('switch', { name: 'Let its runs make phone calls' });
    expect(toggle).not.toBeChecked();
    expect(screen.getByTestId('app-calls-help')).toHaveTextContent('Hexactra cannot tell a number you gave from one the app chose');
    expect(screen.getByTestId('app-calls-help')).toHaveTextContent("the numbers in the app's goal count as numbers you gave");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(host.requests.find((r) => r.method === 'PATCH')).toMatchObject({ body: { allowCalls: true } }));
    expect(Object.keys((host.requests.find((r) => r.method === 'PATCH')!.body ?? {}) as object)).toEqual(['allowCalls']);
  });

  it('saved identity details (E37.6): off by default, needs saved logins, saved as allowSavedIdentity', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses());
    const identity = await screen.findByRole('switch', { name: 'Let it fill my saved identity details' });
    expect(identity).not.toBeChecked();
    expect(identity).toBeDisabled();
    fireEvent.click(screen.getByRole('switch', { name: 'Let it sign in with my saved logins' }));
    await waitFor(() => expect(identity).toBeEnabled());
    fireEvent.click(identity);
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(host.requests.find((r) => r.method === 'PATCH')).toMatchObject({ body: { allowSavedLogins: true, allowSavedIdentity: true } }));
  });

  it('shows the consent text of each scope, the limits, and the app\'s runs (scoped by clientId)', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses());
    expect(await screen.findByRole('heading', { name: 'ChatGPT' })).toBeInTheDocument();
    expect(screen.getByText('Run JavaScript in pages you are signed in to')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Runs at once' })).toHaveValue(2);
    expect(screen.getByRole('spinbutton', { name: 'Runs per day' })).toHaveValue(50);
    await waitFor(() => expect(host.requests.some((r) => r.path.startsWith('/runs?') && r.path.includes(`clientId=${CLIENT}`))).toBe(true));
  });

  it('validates the form and saves only what changed', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses());
    const conc = await screen.findByRole('spinbutton', { name: 'Runs at once' });
    const save = screen.getByRole('button', { name: 'Save limits' });
    expect(save).toBeDisabled();
    fireEvent.change(conc, { target: { value: '0' } });
    expect(screen.getByText('From 1 to 20')).toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Spend per day' }), { target: { value: '1.234' } });
    expect(screen.getByText('At most two decimals')).toBeInTheDocument();
    fireEvent.change(conc, { target: { value: '3' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Spend per day' }), { target: { value: '2.5' } });
    fireEvent.click(screen.getByRole('switch', { name: /Always ask me before purchases/ }));
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await screen.findByText('Limits saved.');
    expect(host.requests.find((r) => r.method === 'PATCH')!.body).toEqual({ maxConcurrentRuns: 3, dailyCostLimitUsd: 2.5, confirmPurchases: false });
  });

  it('Pause on the page', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses());
    fireEvent.click(await screen.findByRole('switch', { name: 'Paused' }));
    await screen.findByText(/Paused: it cannot start runs/);
    expect(host.requests.find((r) => r.method === 'PATCH')!.body).toEqual({ paused: true });
  });

  it('Disconnect asks first, then revokes the grant through the platform route', async () => {
    restore = mockViewport(1440);
    const host = renderAt(`/settings/ai-apps/${CLIENT}`, responses());
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Disconnect ChatGPT?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(host.requests.some((r) => r.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/ai-apps'));
    expect(host.requests.find((r) => r.method === 'DELETE')!.path).toBe(`/oauth/grants/${APP.grantId}`);
  });

  it('without connected_apps:write the controls are read-only and there is no Disconnect', async () => {
    restore = mockViewport(1440);
    renderAt(`/settings/ai-apps/${CLIENT}`, responses(), ['connected_apps:read', 'agent_policies:read']);
    expect(await screen.findByRole('spinbutton', { name: 'Runs at once' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save limits' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument();
  });
});

describe('Connect an AI app', () => {
  it('all good: the preflight passes, four tabs, the MCP URL to copy and the steps', async () => {
    renderAt('/settings/ai-apps/connect', { 'GET /connected-apps/preflight': PREFLIGHT_OK });
    expect(await screen.findByText('Your console is ready for AI apps')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['ChatGPT', 'Claude', 'Claude Code', 'Other MCP client']);
    expect(screen.getAllByTestId('copy-value')[0]).toHaveTextContent('https://console.example.test/api/mcp');
    expect(screen.getByTestId('guide-chatgpt')).toHaveTextContent('keep Server URL and paste https://console.example.test/api/mcp');
    // ChatGPT's own client metadata document is refused (#1542): the guide says to choose DCR, and when it was checked.
    expect(screen.getByTestId('guide-chatgpt')).toHaveTextContent('Registration method to Dynamic Client Registration (DCR)');
    expect(screen.getByTestId('guide-chatgpt')).toHaveTextContent('Steps checked: live on ChatGPT web, 2026-12-14 (#513).');
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Code' }));
    expect(await screen.findByTestId('guide-claude-code')).toBeInTheDocument();
    expect(screen.getAllByTestId('copy-value')[1]).toHaveTextContent('claude mcp add --transport http hexactra https://console.example.test/api/mcp');
    expect(screen.getByTestId('where')).toHaveTextContent('?app=claude-code');
    fireEvent.click(screen.getByRole('tab', { name: 'Other MCP client' }));
    expect(await screen.findByRole('link', { name: 'Access tokens' })).toHaveAttribute('href', '/settings/tokens');
    expect(screen.getByRole('link', { name: 'Agent framework recipes' })).toHaveAttribute('href', expect.stringContaining('agent-frameworks.md'));
    fireEvent.click(screen.getByRole('tab', { name: 'Claude' }));
    expect(await screen.findByTestId('guide-claude')).toHaveTextContent('Add custom connector');
    // Three first prompts, when the steps were checked, and the full recipe (docs/hosted-clients.md, #468).
    expect(screen.getByTestId('first-prompts').querySelectorAll('li')).toHaveLength(3);
    expect(screen.getByTestId('guide-claude')).toHaveTextContent('Steps checked: docs as of 2026-11-18');
    expect(screen.getByRole('link', { name: 'Full recipe and troubleshooting' })).toHaveAttribute('href', expect.stringContaining('docs/hosted-clients.md'));
  });

  it('OAuth off, as a member: who fixes it is the administrator, with no link', async () => {
    const off: AppPreflight = {
      ...PREFLIGHT_OK,
      ready: false,
      checks: [
        { id: 'oauth_enabled', status: 'fail', title: 'Sign-in for AI apps is on', detail: 'The OAuth server is off.', fix: { who: 'admin', path: null, text: 'Ask your administrator to turn on the OAuth server in Administration → OAuth clients.' } },
        { ...PREFLIGHT_OK.checks[1]!, status: 'skip' },
        { ...PREFLIGHT_OK.checks[2]!, status: 'skip' },
      ],
      clients: PREFLIGHT_OK.clients.map((c) => ({ ...c, allowed: c.id === 'other' ? null : false, detail: 'Sign-in for AI apps is off.' })),
    };
    renderAt('/settings/ai-apps/connect', { 'GET /connected-apps/preflight': off });
    expect(await screen.findByText('Before you connect')).toBeInTheDocument();
    const row = screen.getByTestId('preflight-oauth_enabled');
    expect(row).toHaveAttribute('data-status', 'fail');
    expect(row).toHaveTextContent('Ask your administrator to turn on the OAuth server');
    expect(within(row).queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByTestId('client-blocked')).toHaveTextContent('Sign-in for AI apps is off.');
  });

  it('OAuth off, as an administrator: the fix links to the admin page', async () => {
    const off: AppPreflight = {
      ...PREFLIGHT_OK,
      admin: true,
      ready: false,
      checks: [{ id: 'oauth_enabled', status: 'fail', title: 'Sign-in for AI apps is on', detail: 'off', fix: { who: 'admin', path: '/admin/settings/oauth-clients', text: 'Turn on the OAuth server in Administration → OAuth clients.' } }],
    };
    renderAt('/settings/ai-apps/connect', { 'GET /connected-apps/preflight': off });
    expect(await screen.findByRole('link', { name: /Turn on the OAuth server/ })).toHaveAttribute('href', '/admin/settings/oauth-clients');
  });

  it('not public: the public URL check warns and says what to do', async () => {
    const priv: AppPreflight = {
      ...PREFLIGHT_OK,
      ready: false,
      checks: [
        PREFLIGHT_OK.checks[0]!,
        { id: 'public_url', status: 'warn', title: 'The console is on a public HTTPS address', detail: 'APP_URL is http://localhost:3535: hosted clients cannot reach it.', fix: { who: 'admin', path: null, text: 'Ask your administrator to serve the console on a public https:// address.' } },
        { ...PREFLIGHT_OK.checks[2]!, status: 'skip' },
      ],
    };
    renderAt('/settings/ai-apps/connect', { 'GET /connected-apps/preflight': priv });
    const row = await screen.findByTestId('preflight-public_url');
    expect(row).toHaveAttribute('data-status', 'warn');
    expect(row).toHaveTextContent('hosted clients cannot reach it');
    expect(screen.getByTestId('preflight-well_known')).toHaveAttribute('data-status', 'skip');
  });

  it('the steps of every client come from one file, with the URL filled in', () => {
    expect(CONNECT_GUIDES.map((g) => g.id)).toEqual(['chatgpt', 'claude', 'claude-code', 'other']);
    for (const g of CONNECT_GUIDES) expect(stepsFor(g, 'https://x.test/api/mcp').join(' ')).not.toContain('{url}');
  });
});

describe('Started by (#464)', () => {
  const base = { id: '00000000-0000-4000-8000-000000000001', taskId: null, taskName: null, status: 'succeeded', trigger: 'api', goal: 'Book a table', profile: 'default', result: null, error: null, cancelRequested: false, stepCount: 2, createdAt: '2026-11-17T10:00:00.000Z', finishedAt: '2026-11-17T10:01:00.000Z' } as RunListItem;

  it('reads an origin or an app', () => {
    expect(startedBy({ origin: 'web' }).label).toBe('Console');
    expect(startedBy({ origin: 'cli' }).label).toBe('CLI');
    expect(startedBy({ origin: 'schedule' }).label).toBe('Schedule');
    expect(startedBy({ origin: 'android' }).label).toBe('Android');
    expect(startedBy({ origin: 'mcp', client: { id: CLIENT, name: 'chatgpt.com', verified: true } })).toMatchObject({ label: 'ChatGPT', detail: 'chatgpt.com' });
    expect(startedBy({ origin: 'mcp', client: { id: null, name: 'Hermes Agent', verified: false } }).detail).toMatch(/unverified/);
    expect(startedBy({ origin: 'mcp', client: { id: CLIENT, name: 'claude.ai', verified: true } }, { removed: true }).detail).toMatch(/removed app/);
    expect(appDisplayName('claude.ai')).toBe('Claude');
    render(<StartedByChip run={{ origin: 'mcp', client: { id: null, name: 'Hermes Agent', verified: false } }} />);
    expect(screen.getByTestId('started-by')).toHaveTextContent('Hermes Agent?');
  });

  it('the filter lives in the URL and becomes origin or clientId on the API', () => {
    const f = filtersFromParams(new URLSearchParams(`origin=cli,web&app=${CLIENT}&x=1`));
    expect(f).toMatchObject({ origin: ['web', 'cli'], clientId: CLIENT });
    expect(filtersToParams(f).toString()).toContain(`app=${CLIENT}`);
    expect(apiFilter({ ...NO_FILTERS, origin: ['schedule'] }, {}, 'UTC')).toEqual({ origin: ['schedule'] });
    expect(apiFilter(NO_FILTERS, { clientId: CLIENT }, 'UTC')).toEqual({ clientId: CLIENT });
    expect(applyStartedBy(NO_FILTERS, `app:${CLIENT}`)).toMatchObject({ clientId: CLIENT, origin: [] });
    expect(applyStartedBy({ ...NO_FILTERS, clientId: CLIENT }, 'origin:cli')).toMatchObject({ clientId: null, origin: ['cli'] });
    expect(startedByValue({ origin: [], clientId: null })).toBe('');
    expect(matchesFilters({ ...base, origin: 'mcp', client: { id: CLIENT, name: 'x', verified: true } }, { ...NO_FILTERS, clientId: CLIENT }, {}, 'UTC')).toBe(true);
    expect(matchesFilters({ ...base, origin: 'web', client: null }, { ...NO_FILTERS, clientId: CLIENT }, {}, 'UTC')).toBe(false);
  });

  it('the runs list shows the chip and filters by an app', async () => {
    restore = mockViewport(1440);
    const host = renderAt(
      '/runs',
      {
        ...RUNS,
        'GET /runs': { items: [{ ...base, origin: 'mcp', client: { id: CLIENT, name: 'chatgpt.com', verified: true } }], nextCursor: null },
        'GET /tasks': [],
        'GET /connected-apps': [APP],
      },
      ['runs:read', 'runs:write', 'connected_apps:read'],
    );
    expect((await screen.findAllByTestId('started-by'))[0]).toHaveTextContent('ChatGPT');
    const select = screen.getByLabelText('Started by');
    fireEvent.mouseDown(select);
    fireEvent.click(await screen.findByRole('option', { name: 'ChatGPT' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`app=${CLIENT}`));
    await waitFor(() => expect(host.requests.some((r) => r.path.startsWith('/runs?') && r.path.includes(`clientId=${CLIENT}`))).toBe(true));
    expect(screen.getByText('Started by: ChatGPT')).toBeInTheDocument();
  });
});

describe('limits draft', () => {
  it('validates and diffs', () => {
    const d = toDraft(LIMITS);
    expect(draftErrors(d)).toEqual({});
    expect(draftErrors({ ...d, dailyRunLimit: '1001' }).dailyRunLimit).toBe('From 1 to 1,000');
    expect(draftErrors({ ...d, policyId: 'builtin:thorough', allowedPolicyIds: ['builtin:economy'] }).policyId).toMatch(/allowed/);
    expect(draftPatch({ ...d, dailyCostLimitUsd: '3', allowedDomains: ['shop.example.test'] }, LIMITS)).toEqual({ dailyCostLimitUsd: 3, allowedDomains: ['shop.example.test'] });
    expect(draftPatch(d, LIMITS)).toEqual({});
  });
});

describe('AI app limits (admin, #465)', () => {
  const DOC = { version: 7, mcp: { elicitation: true, advertiseStepUpTools: true, maxConcurrentRunsPerApp: 3, externalAppsEnabled: true, patMcpEnabled: true, rateLimitPerCredential: 120, sensitiveHosts: ['bank.example.test'] } };
  const ADMIN_APP = {
    grantId: 'cccccccc-3333-4333-8333-333333333333',
    clientId: CLIENT,
    name: 'chatgpt.com',
    displayName: 'ChatGPT',
    user: { id: 'dddddddd-4444-4444-8444-444444444444', email: 'person.a@example.test', displayName: 'Person A' },
    scopes: APP.scopes,
    connectedAt: '2026-11-01T10:00:00.000Z',
    lastUsedAt: null,
    runs30d: 4,
  };
  const ACTIVITY = {
    items: [
      { id: 'a1', createdAt: '2026-11-18T09:00:00.000Z', userId: ADMIN_APP.user.id, event: 'tool_call', credentialKind: 'oauth', clientId: CLIENT, clientName: 'chatgpt.com', tool: 'browser_navigate', effect: 'write', runId: null, taskId: null, sessionId: 'eeeeeeee-5555-4555-8555-555555555555', questionId: null, outcome: 'confirmation_required', errorCode: 'CONFIRMATION_REQUIRED', durationMs: 40, requestId: null, detail: { host: 'bank.example.test' } },
    ],
    nextCursor: null,
  };
  const renderPage = (permissions: string[], extra: Record<string, unknown> = {}) => {
    const host = createTestPlatformHost({
      permissions,
      responses: { 'GET /system-settings': DOC, 'PATCH /system-settings': { version: 8 }, 'GET /admin/connected-apps': [ADMIN_APP], 'GET /admin/mcp/activity': ACTIVITY, ...extra },
    });
    render(
      <PlatformHostProvider host={host}>
        <ConfirmProvider>
          <MemoryRouter>
            <ExternalAiAppsPage />
          </MemoryRouter>
        </ConfirmProvider>
      </PlatformHostProvider>,
    );
    return host;
  };

  it('reads the mcp namespace and saves the switches, limits and sensitive sites with If-Match', async () => {
    const host = renderPage(['system_settings:read', 'system_settings:write']);
    const conc = await screen.findByRole('spinbutton', { name: 'Runs at once per app' });
    expect(conc).toHaveValue(3);
    expect(screen.getByRole('spinbutton', { name: 'Runs per day per app' })).toHaveValue(200);
    expect(screen.getByRole('spinbutton', { name: 'Actions per minute per app' })).toHaveValue(30);
    fireEvent.change(conc, { target: { value: '25' } });
    expect(screen.getByText('From 1 to 20')).toBeInTheDocument();
    fireEvent.change(conc, { target: { value: '4' } });
    fireEvent.click(screen.getByRole('switch', { name: /AI apps signed in with OAuth/ }));
    expect(screen.getByText('AI apps signed in with OAuth are refused.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Sensitive sites' }), { target: { value: 'bank.example.test\nhttps://pay.example.test/x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(/takes effect within a few seconds\./);
    const patch = host.requests.find((r) => r.method === 'PATCH');
    expect(patch).toMatchObject({ body: { mcp: { maxConcurrentRunsPerApp: 4, maxDailyRunsPerApp: 200, externalAppsEnabled: false, patMcpEnabled: true, rateLimitPerCredential: 120, sensitiveHosts: ['bank.example.test', 'pay.example.test'] } } });
    // Without oauth_clients:read and mcp_activity:read, the lists are not shown (nor fetched).
    expect(screen.queryByRole('heading', { name: 'Connected apps' })).not.toBeInTheDocument();
    expect(host.requests.some((r) => r.path?.startsWith('/admin/mcp/activity'))).toBe(false);
    expect(screen.getByRole('link', { name: /OAuth clients/ })).toHaveAttribute('href', '/admin/settings/oauth-clients');
  });

  it('the step-up form (#531): automatic by default, saved with the rest', async () => {
    const host = renderPage(['system_settings:read', 'system_settings:write']);
    const select = await screen.findByRole('combobox', { name: 'How an app asks for more permission' });
    expect(select).toHaveTextContent('Automatic (recommended)');
    expect(screen.getByText(/ChatGPT gets a tool error carrying the sign-in challenge/)).toBeInTheDocument();
    fireEvent.mouseDown(select);
    fireEvent.click(await screen.findByRole('option', { name: 'HTTP 403 for every app' }));
    expect(screen.getByText(/The 403 with WWW-Authenticate, for every app/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(/takes effect within a few seconds\./);
    expect(host.requests.find((r) => r.method === 'PATCH')).toMatchObject({ body: { mcp: { stepUpForm: 'http' } } });
  });

  it('read-only without system_settings:write: no Save, controls disabled', async () => {
    renderPage(['system_settings:read']);
    expect(await screen.findByRole('spinbutton', { name: 'Runs at once per app' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: /AI apps signed in with OAuth/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('every user\'s connected apps with Disconnect (oauth_clients:write), and their activity (mcp_activity:read)', async () => {
    const host = renderPage(['system_settings:read', 'oauth_clients:read', 'oauth_clients:write', 'mcp_activity:read'], { [`DELETE /admin/connected-apps/grants/${ADMIN_APP.grantId}`]: null });
    expect((await screen.findAllByText('person.a@example.test')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText(/browser_navigate bank\.example\.test/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Needs your approval').length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Disconnect' })[0]!);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Disconnect ChatGPT from person.a@example.test?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(host.requests.some((r) => r.method === 'DELETE' && r.path === `/admin/connected-apps/grants/${ADMIN_APP.grantId}`)).toBe(true));
  });

  it('renders at 390 px (cards) and at 1440 px (tables)', async () => {
    for (const width of [390, 1440]) {
      const undo = mockViewport(width);
      try {
        renderPage(['system_settings:read', 'oauth_clients:read', 'mcp_activity:read']);
        expect((await screen.findAllByText('person.a@example.test')).length).toBeGreaterThan(0);
        expect(screen.queryAllByRole('table').length > 0).toBe(width === 1440);
        cleanup();
      } finally {
        undo();
      }
    }
  });

  it('Disconnect is not offered with oauth_clients:read alone', async () => {
    renderPage(['system_settings:read', 'oauth_clients:read']);
    expect((await screen.findAllByText('person.a@example.test')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument();
  });
});


// E63.7 (#1500): one place for the apps that hold an OAuth grant.
describe('one place for AI apps (E63.7)', () => {
  it('Settings offers no Connected apps card; AI apps is the card', () => {
    const cards = USER_SETTINGS_SECTIONS.flatMap((s) => s.cards);
    expect(cards.find((c) => c.path === '/settings/connected-apps')).toBeUndefined();
    expect(cards.filter((c) => c.path === '/settings/ai-apps')).toHaveLength(1);
  });

  it('the old Connected apps path redirects a viewer with connected_apps:read to AI apps', () => {
    const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'App.tsx'), 'utf8');
    expect(app).toMatch(/<Route path="settings\/connected-apps" element=\{<RequirePermission permission="connected_apps:read" fallback=\{<ConnectedAppsPage \/>\}><Navigate to="\/settings\/ai-apps" replace \/><\/RequirePermission>\} \/>/);
  });
});
