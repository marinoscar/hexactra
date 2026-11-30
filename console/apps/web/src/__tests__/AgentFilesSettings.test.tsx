// Agent files (E57.3, #1136): the administrator's Agent files page.
import { configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';

import { AgentFilesSettingsPage } from '../pages/AgentFilesSettingsPage';
import { ConfirmProvider, formatBytes } from '../ui';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const SETTINGS = { enabled: true, keepHours: 24, maxFileMb: 500, ownerQuotaMb: 5120, webFetchSaveMb: 100, fileReadChars: 200_000, fileReadCallChars: 50_000, fileReadMaxMb: 50, mcpFileArgumentMb: 5, viewPagesPerRun: 20 };
const USAGE = { files: 12, bytes: 325_058_560, owners: 3 };

function renderPage(stored: Record<string, unknown> = {}, permissions = ['system_settings:read', 'system_settings:write']) {
  const current = { ...SETTINGS, usage: USAGE, ...stored };
  const host = createTestPlatformHost({
    permissions,
    responses: {
      'GET /admin/files/settings': current,
      'PUT /admin/files/settings': (r: TestApiRequest) => ({ ...current, ...(r.body as object) }),
    },
  });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter>
          <AgentFilesSettingsPage />
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}
const puts = (host: { requests: TestApiRequest[] }) => host.requests.filter((r) => r.method === 'PUT').map((r) => r.body);

describe('Agent files settings', () => {
  it('shows the settings and what is stored now', async () => {
    renderPage();
    expect(await screen.findByRole('spinbutton', { name: 'Hours a file is kept' })).toHaveValue(24);
    expect(screen.getByRole('switch', { name: 'The agent may hold files' })).toBeChecked();
    expect(screen.getByRole('spinbutton', { name: 'Largest file in MB' })).toHaveValue(500);
    expect(screen.getByRole('spinbutton', { name: 'Storage per owner in MB' })).toHaveValue(5120);
    expect(screen.getByText('12 files, 310 MB, held for 3 people.')).toBeInTheDocument();
    expect(screen.getByText(/5 GB/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('shows the largest file kept from the web and saves a change to it alone (E57.22)', async () => {
    const host = renderPage();
    const field = await screen.findByRole('spinbutton', { name: 'Largest file kept from the web in MB' });
    expect(field).toHaveValue(100);
    expect(screen.getByText(/One run may keep 5 times this in total/)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: '501' } });
    expect(screen.getByText('From 1 to 500')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(field, { target: { value: '250' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(host)).toEqual([{ webFetchSaveMb: 250 }]));
  });

  it('shows the largest file given to an added tool and saves a change to it alone (E57.21)', async () => {
    const host = renderPage();
    const field = await screen.findByRole('spinbutton', { name: 'Largest file given to an added tool in MB' });
    expect(field).toHaveValue(5);
    fireEvent.change(field, { target: { value: '26' } });
    expect(screen.getByText('From 1 to 25')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(field, { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(host)).toEqual([{ mcpFileArgumentMb: 12 }]));
  });

  it('shows the file pages a job may see and saves a change to it alone (E58.18)', async () => {
    const host = renderPage();
    const field = await screen.findByRole('spinbutton', { name: 'File pages a job may see' });
    expect(field).toHaveValue(20);
    fireEvent.change(field, { target: { value: '501' } });
    expect(screen.getByText('From 1 to 500')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(field, { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(host)).toEqual([{ viewPagesPerRun: 40 }]));
  });

  it('says so when nothing is stored', async () => {
    renderPage({ usage: { files: 0, bytes: 0, owners: 0 } });
    expect(await screen.findByText('No files.')).toBeInTheDocument();
  });

  it('saves only what changed, and warns that a shorter time applies to stored files', async () => {
    const host = renderPage();
    fireEvent.change(await screen.findByRole('spinbutton', { name: 'Hours a file is kept' }), { target: { value: '1' } });
    expect(screen.getByText(/also applies to the files already stored: the next hourly cleanup deletes every file older than 1 hour\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(host)).toEqual([{ keepHours: 1 }]));
    expect(await screen.findByText(/Saved/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.queryByText(/also applies to the files already stored/)).not.toBeInTheDocument();
  });

  it('does not warn when the time gets longer, and switches files off', async () => {
    const host = renderPage();
    fireEvent.change(await screen.findByRole('spinbutton', { name: 'Hours a file is kept' }), { target: { value: '48' } });
    expect(screen.queryByText(/also applies to the files already stored/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'The agent may hold files' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(host)).toEqual([{ enabled: false, keepHours: 48 }]));
  });

  it('refuses a value out of range', async () => {
    renderPage();
    fireEvent.change(await screen.findByRole('spinbutton', { name: 'Hours a file is kept' }), { target: { value: '721' } });
    expect(screen.getByText('From 1 to 720')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Hours a file is kept' }), { target: { value: '24' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Largest file in MB' }), { target: { value: '501' } });
    expect(screen.getByText('From 1 to 500')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Largest file in MB' }), { target: { value: '1.5' } });
    expect(screen.getByText('A whole number')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('shows and saves the reading limits (E57.18), and refuses one out of range', async () => {
    const host = renderPage();
    const perJob = await screen.findByRole('spinbutton', { name: 'Characters one job may read from files' });
    expect(perJob).toHaveValue(200_000);
    expect(screen.getByRole('spinbutton', { name: 'Characters one read returns' })).toHaveValue(50_000);
    expect(screen.getByRole('spinbutton', { name: 'Largest file read in MB' })).toHaveValue(50);
    expect(screen.getByRole('region', { name: 'Reading files' })).toHaveTextContent('A file is never opened or run');
    fireEvent.change(perJob, { target: { value: '999' } });
    expect(screen.getByText('From 1,000 to 5,000,000')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(perJob, { target: { value: '400000' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Characters one read returns' }), { target: { value: '500001' } });
    expect(screen.getByText('From 1,000 to 500,000')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Characters one read returns' }), { target: { value: '20000' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Largest file read in MB' }), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(host)).toEqual([{ fileReadChars: 400_000, fileReadCallChars: 20_000, fileReadMaxMb: 10 }]));
  });

  it('is read-only without system_settings:write', async () => {
    renderPage({}, ['system_settings:read']);
    expect(await screen.findByRole('spinbutton', { name: 'Hours a file is kept' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'The agent may hold files' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.getByText('12 files, 310 MB, held for 3 people.')).toBeInTheDocument();
  });
});

describe('formatBytes', () => {
  it('reads as a person writes a size', () => {
    expect([0, 812, 1024, 1536, 10 * 1024, 3.44 * 1024 ** 2, 310 * 1024 ** 2, 5 * 1024 ** 3, 1024 ** 2 - 1, 2 * 1024 ** 4].map((n) => formatBytes(n))).toEqual([
      '0 B',
      '812 B',
      '1 KB',
      '1.5 KB',
      '10 KB',
      '3.4 MB',
      '310 MB',
      '5 GB',
      '1 MB',
      '2 TB',
    ]);
    expect([formatBytes(null), formatBytes(undefined), formatBytes(Number.NaN), formatBytes(-1)]).toEqual(['0 B', '0 B', '0 B', '0 B']);
  });
});
