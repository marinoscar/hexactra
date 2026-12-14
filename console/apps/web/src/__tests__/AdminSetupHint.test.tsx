// Owner pages link to the administrator setup they depend on (E63.8, #1501). A viewer who holds the admin page's permission gets
// "… in Administration → <card>" with a link; anyone else reads only the page's plain reason, with no link. The hint grants nothing.
import { KgraphSettingsPage } from '../pages/KgraphSettingsPage';
import { render, screen, waitFor, within } from '@testing-library/react';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost } from '@marinoscar/platform-web/testing';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { KgraphOffNotice } from '../kgraph/labels';
import type { KgStatus } from '../kgraph/api';
import { DecisionModelSettingsPage } from '../pages/DecisionModelSettingsPage';
import { FilesPage } from '../pages/FilesPage';
import { SkillsPage } from '../pages/SkillsPage';
import { ConfirmProvider } from '../ui';
import { AdminSetupHint } from '../ui/AdminSetupHint';
import { WebSearchSection } from '../webSearch/WebSearchSection';

const ADMIN = 'system_settings:read';

function mount(ui: React.ReactNode, permissions: string[], responses: Record<string, unknown> = {}) {
  const host = createTestPlatformHost({ permissions, responses: responses as never });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter>{ui}</MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}

const hintLink = () => within(screen.getByTestId('admin-setup-hint')).getByRole('link');

describe('AdminSetupHint', () => {
  it('links a viewer who holds the admin page permission to that page', () => {
    mount(<AdminSetupHint permission={ADMIN} to="/admin/settings/web-search" page="Web search" action="Turn it on" />, [ADMIN]);
    expect(screen.getByTestId('admin-setup-hint')).toHaveTextContent('Turn it on in Administration → Web search.');
    expect(hintLink()).toHaveAttribute('href', '/admin/settings/web-search');
  });

  it('shows nothing to a viewer without it: no link, no promise', () => {
    mount(<AdminSetupHint permission={ADMIN} to="/admin/settings/web-search" page="Web search" />, ['web_search:read']);
    expect(screen.queryByTestId('admin-setup-hint')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});

const USAGE = { files: 0, bytes: 0, quotaUsedBytes: 0, quotaBytes: 5120 * 1024 * 1024, maxFileBytes: 500 * 1024 * 1024, keepHours: 24 };

describe('Files: agent files switched off', () => {
  it('links an administrator to Agent files, and tells anyone else only that the administrator switched them off', async () => {
    mount(<FilesPage />, ['files:read', ADMIN], { 'GET /files/usage': { ...USAGE, enabled: false } });
    await screen.findByTestId('files-off');
    expect(hintLink()).toHaveAttribute('href', '/admin/settings/agent-files');
  });

  it('no link without the admin permission', async () => {
    mount(<FilesPage />, ['files:read'], { 'GET /files/usage': { ...USAGE, enabled: false } });
    expect(await screen.findByTestId('files-off')).toHaveTextContent('Files are switched off by the administrator.');
    expect(screen.queryByTestId('admin-setup-hint')).toBeNull();
  });

  it('no hint while files are on', async () => {
    mount(<FilesPage />, ['files:read', ADMIN], { 'GET /files/usage': { ...USAGE, enabled: true }, 'GET /files': { items: [], nextCursor: null } });
    await screen.findByTestId('files-usage');
    expect(screen.queryByTestId('admin-setup-hint')).toBeNull();
  });
});

describe('Decision model: the administrator switch off', () => {
  const off = { adminEnabled: false, available: false, enabled: true, defaultMode: 'standard' };
  it('links an administrator to Decision model for everyone', async () => {
    mount(<DecisionModelSettingsPage />, ['user_settings:read', ADMIN], { 'GET /me/decision-model': off });
    await screen.findByTestId('dm-admin-off');
    expect(hintLink()).toHaveAttribute('href', '/admin/settings/decision-model');
  });
  it('no link for anyone else, and none while it is on', async () => {
    mount(<DecisionModelSettingsPage />, ['user_settings:read'], { 'GET /me/decision-model': off });
    await screen.findByTestId('dm-admin-off');
    expect(screen.queryByTestId('admin-setup-hint')).toBeNull();
  });
});

describe('Knowledge Graph: not allowed on this console', () => {
  const base = { user: true, available: false, everyday: false, autoApproveFacts: false } as unknown as KgStatus;
  const page = (status: unknown, permissions: string[]) => mount(<KgraphSettingsPage />, permissions, { 'GET /kgraph/status': status });
  it('the settings page links a viewer with kgraph:admin to Knowledge Graph for everyone', async () => {
    page({ ...base, deployment: false }, ['kgraph:read', 'kgraph:admin']);
    await screen.findByTestId('admin-setup-hint');
    expect(hintLink()).toHaveAttribute('href', '/admin/settings/kgraph');
  });
  it('no link without kgraph:admin', async () => {
    page({ ...base, deployment: false }, ['kgraph:read', ADMIN]);
    await screen.findByText(/has not allowed the Knowledge Graph/);
    expect(screen.queryByTestId('admin-setup-hint')).toBeNull();
  });
  it('the off notice the Map shares carries no hint (its chunks stay as the baseline, bundle:compare)', () => {
    mount(<KgraphOffNotice status={{ ...base, deployment: false } as KgStatus} />, ['kgraph:read', 'kgraph:admin']);
    expect(screen.queryByTestId('admin-setup-hint')).toBeNull();
  });
});

describe('Skills: the deployment switch off', () => {
  const reads = { 'GET /skills?archived=false': [], 'GET /skills?archived=all': [], 'GET /user-settings': { skills: { enabled: true } } };
  it('tells an administrator, with the link', async () => {
    mount(<SkillsPage />, ['skills:read', ADMIN], { ...reads, 'GET /system-settings': { version: 1, skills: { enabled: false } } });
    await screen.findByTestId('skills-deployment-off');
    expect(hintLink()).toHaveAttribute('href', '/admin/settings/skills');
  });
  it('says nothing while it is on', async () => {
    const host = mount(<SkillsPage />, ['skills:read', ADMIN], { ...reads, 'GET /system-settings': { version: 1, skills: { enabled: true } } });
    await waitFor(() => expect(host.requests.some((r) => r.path === '/system-settings')).toBe(true));
    expect(screen.queryByTestId('skills-deployment-off')).toBeNull();
  });
  it('never reads the system settings for a viewer who may not', async () => {
    const host = mount(<SkillsPage />, ['skills:read'], reads);
    await waitFor(() => expect(host.requests.some((r) => r.path.startsWith('/skills'))).toBe(true));
    expect(host.requests.some((r) => r.path === '/system-settings')).toBe(false);
    expect(screen.queryByTestId('skills-deployment-off')).toBeNull();
  });
});

describe('Web search: blocked by the deployment', () => {
  const status = (reason: string) => ({ enabled: false, reason, provider: null, today: { calls: 0, limit: null, remaining: null }, perRunLimit: null });
  const reads = { 'GET /web-search/providers': [], 'GET /service-credentials': [], 'GET /user-settings': {} };
  it('links an administrator to Web search when it is switched off or has no provider', async () => {
    mount(<WebSearchSection />, ['web_search:read', ADMIN], { ...reads, 'GET /web-search/status': status('disabled_by_admin') });
    expect(await screen.findByText('Your administrator switched web search off.')).toBeInTheDocument();
    expect(hintLink()).toHaveAttribute('href', '/admin/settings/web-search');
  });
  it('no hint when the owner switched it off, or for a viewer without the admin permission', async () => {
    mount(<WebSearchSection />, ['web_search:read', ADMIN], { ...reads, 'GET /web-search/status': status('disabled_by_you') });
    await screen.findByText(/You switched web search off/);
    expect(screen.queryByTestId('admin-setup-hint')).toBeNull();
  });
});
