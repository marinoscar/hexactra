// Agent files (E57.5, #1138): the Files page, the Files section of a run, uploads and the words of the model.
import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestApiError, createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';

import { FileApiError, downloadFile, fileNavigation, uploadFile, type AgentFile } from '../files/api';
import { deletedStepFiles, fileErrorMessage, stepFiles, timeLeft, typeLabel, usageLine } from '../files/model';
import { RunFiles } from '../files/RunFiles';
import { NAVIGATION } from '../config/navigation';
import { FilesPage } from '../pages/FilesPage';
import { ConfirmProvider, ToastHost, dismissToast } from '../ui';
import { mockViewport } from './matchMedia';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const MB = 1024 * 1024;
const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const RUN = '11111111-1111-4111-8111-111111111111';
const CHAT = '22222222-2222-4222-8222-222222222222';
const ALL = ['files:read', 'files:write', 'files:download', 'files:delete'];
const USAGE = { enabled: true, files: 12, bytes: 310 * MB, quotaUsedBytes: 310 * MB, quotaBytes: 5120 * MB, maxFileBytes: 500 * MB, keepHours: 24 };
const MARKUP = '<img src=x onerror="alert(1)">.pdf';

let n = 0;
function file(over: Partial<AgentFile> = {}): AgentFile {
  n += 1;
  const id = `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
  return {
    id,
    handle: `file_${String(n).padStart(10, '0')}`,
    name: `statement-${n}.pdf`,
    contentType: 'application/pdf',
    mismatch: false,
    size: 84 * 1024,
    sha256: 'ab'.repeat(32),
    source: 'download',
    runId: RUN,
    chatId: null,
    originDomain: 'bank.example',
    state: 'ready',
    failureCode: null,
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    expiresAt: new Date(NOW + 5 * 3_600_000 + 12 * 60_000 + 30_000).toISOString(),
    ...over,
  };
}

interface Setup {
  usage?: Record<string, unknown>;
  files?: AgentFile[];
  permissions?: string[];
  responses?: Record<string, unknown>;
  url?: string;
}

function host({ usage = {}, files = [], permissions = ALL, responses = {} }: Setup) {
  return createTestPlatformHost({
    permissions,
    responses: {
      'GET /files/usage': { ...USAGE, ...usage },
      'GET /files': (r: TestApiRequest) => {
        const q = new URLSearchParams(r.path.split('?')[1] ?? '');
        return { items: files.filter((f) => (!q.get('source') || f.source === q.get('source')) && (!q.get('runId') || f.runId === q.get('runId'))), nextCursor: null };
      },
      ...responses,
    },
  });
}

function renderPage(setup: Setup = {}) {
  const h = host(setup);
  render(
    <PlatformHostProvider host={h}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[setup.url ?? '/files']}>
          <FilesPage />
          <ToastHost />
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return h;
}
const listCalls = (h: { requests: TestApiRequest[] }) => h.requests.filter((r) => r.method === 'GET' && /^\/files(\?|$)/.test(r.path));

// ---- A fake XMLHttpRequest: the upload's transport, driven by the test ----

class FakeXhr {
  static sent: FakeXhr[] = [];
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  responseText = '';
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: FormData | null = null;
  aborted = false;
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: FormData) {
    this.body = body;
    FakeXhr.sent.push(this);
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total });
  }
  answer(status: number, body: unknown) {
    this.status = status;
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body);
    this.onload?.();
  }
}

const picked = (name: string, size = 2048) => {
  const f = new File(['x'], name, { type: 'application/pdf' });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};
const pick = (...files: File[]) => fireEvent.change(screen.getByTestId('file-picker-input'), { target: { files } });
const sent = async (count = 1) => {
  await waitFor(() => expect(FakeXhr.sent).toHaveLength(count));
  return FakeXhr.sent[count - 1]!;
};

let restoreViewport: (() => void) | null = null;
beforeEach(() => {
  FakeXhr.sent = [];
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  // The clock reads NOW (the fixtures' times are relative to it); timers stay real unless a test fakes them too.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  restoreViewport?.();
  restoreViewport = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  dismissToast();
});

describe('Files page: the list', () => {
  it('shows the usage line with the hours from the setting, and each file with its source, site, run and time left', async () => {
    const files = [
      file({ name: 'march.pdf' }),
      file({ name: 'mine.csv', source: 'owner', runId: null, originDomain: null, contentType: 'text/csv', size: 3 * MB }),
      file({ name: 'from-chat.xlsx', source: 'account', runId: null, chatId: CHAT, originDomain: null }),
    ];
    renderPage({ files, usage: { keepHours: 48 } });
    expect(await screen.findByText('12 files, 310 MB of 5 GB. Files are deleted 48 hours after they are stored.')).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Files' });
    const row = (name: string) => within(table).getByText(name).closest('tr')!;
    expect(within(row('march.pdf')).getByText('Downloaded')).toBeInTheDocument();
    expect(within(row('march.pdf')).getByText('bank.example')).toBeInTheDocument();
    expect(within(row('march.pdf')).getByText('84 KB')).toBeInTheDocument();
    expect(within(row('march.pdf')).getByText('deleted in 5 h 12 min')).toBeInTheDocument();
    // The link is in the From column, and in the line under the name that takes its place on a narrower table.
    for (const link of within(row('march.pdf')).getAllByRole('link', { name: 'Run 11111111' })) expect(link).toHaveAttribute('href', `/runs/${RUN}`);
    expect(within(row('mine.csv')).getByText('Added by you')).toBeInTheDocument();
    expect(within(row('mine.csv')).queryByRole('link')).not.toBeInTheDocument();
    expect(within(row('from-chat.xlsx')).getByText('From an account')).toBeInTheDocument();
    for (const link of within(row('from-chat.xlsx')).getAllByRole('link', { name: 'Chat' })) expect(link).toHaveAttribute('href', `/chat/${CHAT}`);
  });

  it('reads usage first and then the list', async () => {
    const h = renderPage({ files: [file()] });
    await screen.findByRole('table', { name: 'Files' });
    expect(h.requests.map((r) => r.path)).toEqual(['/files/usage', '/files?limit=50']);
  });

  it('is cards on a phone, with every action a named button', async () => {
    restoreViewport = mockViewport(390);
    renderPage({ files: [file({ name: 'march.pdf' })] });
    const list = await screen.findByRole('list', { name: 'Files' });
    expect(within(list).getByText('march.pdf')).toBeInTheDocument();
    expect(within(list).getByText('deleted in 5 h 12 min')).toBeInTheDocument();
    for (const name of ['Details of march.pdf', 'Download march.pdf', 'Delete march.pdf']) expect(within(list).getByRole('button', { name })).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('notes a file whose content does not match its extension', async () => {
    renderPage({ files: [file({ name: 'invoice.pdf', contentType: 'text/html', mismatch: true }), file({ name: 'fine.pdf' })] });
    const row = (await screen.findByText('invoice.pdf')).closest('tr')!;
    expect(within(row).getByTestId('file-mismatch')).toHaveTextContent('The content is HTML, which does not match the name.');
    expect(within(screen.getByText('fine.pdf').closest('tr')!).queryByTestId('file-mismatch')).not.toBeInTheDocument();
  });

  it('shows a name that contains markup as text: no element, no link, no handler comes from it', async () => {
    renderPage({ files: [file({ name: MARKUP, runId: null })] });
    const cell = await screen.findByTestId('file-name');
    expect(cell.textContent).toBe(MARKUP);
    expect(cell.children).toHaveLength(0);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('[onerror]')).toBeNull();
    for (const a of Array.from(document.querySelectorAll('a'))) expect(a.getAttribute('href') ?? '').not.toContain('img');
    // The details and the delete question show it as text too.
    fireEvent.click(screen.getByRole('button', { name: `Delete ${MARKUP}` }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(MARKUP);
    expect(document.querySelector('img')).toBeNull();
  });

  it('filters by source and by run through the list call, and offers the runs the files came from', async () => {
    const other = '33333333-3333-4333-8333-333333333333';
    const h = renderPage({ files: [file({ name: 'a.pdf' }), file({ name: 'b.pdf', runId: other }), file({ name: 'c.txt', source: 'owner', runId: null })] });
    await screen.findByText('a.pdf');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Source' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Added by you' }));
    await waitFor(() => expect(screen.queryByText('a.pdf')).not.toBeInTheDocument());
    expect(screen.getByText('c.txt')).toBeInTheDocument();
    expect(listCalls(h).at(-1)!.path).toBe('/files?source=owner&limit=50');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Source' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Every source' }));
    await screen.findByText('a.pdf');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Run' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Run 33333333' }));
    await waitFor(() => expect(screen.queryByText('a.pdf')).not.toBeInTheDocument());
    expect(screen.getByText('b.pdf')).toBeInTheDocument();
    expect(listCalls(h).at(-1)!.path).toBe(`/files?runId=${other}&limit=50`);
  });

  it('says "No file matches" under a filter, with a way back', async () => {
    renderPage({ files: [file({ name: 'a.pdf' })], url: '/files?source=mail' });
    expect(await screen.findByText('No file matches.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear the filters' }));
    expect(await screen.findByText('a.pdf')).toBeInTheDocument();
  });

  it('pages with "Show more"', async () => {
    const first = file({ name: 'first.pdf' });
    const second = file({ name: 'second.pdf' });
    const h = renderPage({
      responses: {
        'GET /files': (r: TestApiRequest) => (r.path.includes('cursor=') ? { items: [second], nextCursor: null } : { items: [first], nextCursor: first.id }),
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('second.pdf')).toBeInTheDocument();
    expect(screen.getByText('first.pdf')).toBeInTheDocument();
    expect(listCalls(h).at(-1)!.path).toBe(`/files?limit=50&cursor=${first.id}`);
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
  });
});

describe('Files page: empty and off', () => {
  it('explains what agent files are and how to give the agent one', async () => {
    renderPage({ usage: { files: 0, bytes: 0 } });
    expect(await screen.findByText('No files yet')).toBeInTheDocument();
    expect(screen.getByText(/Agent files are what your agent holds while it works for you/)).toBeInTheDocument();
    expect(screen.getByTestId('files-usage')).toHaveTextContent('0 files, 0 B of 5 GB. Files are deleted 24 hours after they are stored.');
    expect(screen.getByText(/To give your agent a file, add it here \(or drop it on this page\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add a file' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add file' })).toBeInTheDocument();
  });

  it('says files are switched off by the administrator and makes no list call', async () => {
    const h = renderPage({ usage: { enabled: false, files: 0, bytes: 0 }, files: [file()] });
    expect(await screen.findByTestId('files-off')).toHaveTextContent('Files are switched off by the administrator.');
    expect(listCalls(h)).toEqual([]);
    expect(h.requests.map((r) => r.path)).toEqual(['/files/usage']);
    expect(screen.queryByRole('button', { name: 'Add file' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('file-drop-zone')).not.toBeInTheDocument();
    expect(screen.queryByText('No files yet')).not.toBeInTheDocument();
  });

  it('hides what the viewer may not do', async () => {
    renderPage({ files: [file({ name: 'a.pdf' })], permissions: ['files:read'] });
    await screen.findByText('a.pdf');
    expect(screen.queryByRole('button', { name: 'Add file' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download a.pdf' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete a.pdf' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Details of a.pdf' })).toBeInTheDocument();
  });

  it('shows a load failure', async () => {
    renderPage({ responses: { 'GET /files': () => Promise.reject(createTestApiError(503, 'x', 'STORAGE_UNAVAILABLE')) } });
    expect(await screen.findByRole('alert')).toHaveTextContent('File storage is not available right now. Try again in a moment.');
  });
});

describe('Files page: download, delete and details', () => {
  it('downloads by asking for the link, then sending the browser to it', async () => {
    const f = file({ name: 'a.pdf' });
    const go = vi.spyOn(fileNavigation, 'go').mockImplementation(() => undefined);
    const h = renderPage({ files: [f], responses: { [`POST /files/${f.id}/link`]: { url: '/api/files/content/tok-1.abc', expiresAt: new Date(NOW + 900_000).toISOString() } } });
    fireEvent.click(await screen.findByRole('button', { name: 'Download a.pdf' }));
    await waitFor(() => expect(go).toHaveBeenCalledWith('/api/files/content/tok-1.abc'));
    expect(h.requests.some((r) => r.method === 'POST' && r.path === `/files/${f.id}/link`)).toBe(true);
  });

  it('refuses a link that is not the console content path', async () => {
    const go = vi.fn();
    const h = host({ responses: { 'POST /files/x/link': { url: 'https://evil.example/a.pdf' } } });
    await expect(downloadFile(h.api, 'x', go)).rejects.toMatchObject({ code: 'FILE_LINK_INVALID' });
    const h2 = host({ responses: { 'POST /files/x/link': { url: '/api/files/content/../../auth/me' } } });
    await expect(downloadFile(h2.api, 'x', go)).rejects.toBeInstanceOf(FileApiError);
    expect(go).not.toHaveBeenCalled();
  });

  it('deletes after a confirmation, removes the row and reads usage again', async () => {
    const f = file({ name: 'a.pdf' });
    const h = renderPage({ files: [f, file({ name: 'keep.pdf' })], responses: { [`DELETE /files/${f.id}`]: null } });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete a.pdf' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('"a.pdf" is deleted now.');
    // Cancel keeps it.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(h.requests.some((r) => r.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Delete a.pdf' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('a.pdf')).not.toBeInTheDocument());
    expect(screen.getByText('keep.pdf')).toBeInTheDocument();
    expect(h.requests.filter((r) => r.method === 'DELETE').map((r) => r.path)).toEqual([`/files/${f.id}`]);
    expect(await screen.findByText('File deleted')).toBeInTheDocument();
    await waitFor(() => expect(h.requests.filter((r) => r.path === '/files/usage').length).toBeGreaterThan(1));
  });

  it('drops a file that turns out to be gone when it is downloaded', async () => {
    const f = file({ name: 'gone.pdf' });
    renderPage({ files: [f], responses: { [`POST /files/${f.id}/link`]: () => Promise.reject(createTestApiError(410, 'x', 'FILE_EXPIRED')) } });
    fireEvent.click(await screen.findByRole('button', { name: 'Download gone.pdf' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This file is no longer stored.');
    expect(screen.queryByTestId('file-name')).not.toBeInTheDocument();
  });

  it("opens one file's details, read again from the server", async () => {
    const f = file({ name: 'a.pdf' });
    const h = renderPage({ files: [f], responses: { [`GET /files/${f.id}`]: { ...f, sha256: 'cd'.repeat(32) } } });
    fireEvent.click(await screen.findByRole('button', { name: 'Details of a.pdf' }));
    const dialog = await screen.findByRole('dialog', { name: 'a.pdf' });
    expect(within(dialog).getByText(f.handle)).toBeInTheDocument();
    expect(await within(dialog).findByText('cd'.repeat(32))).toBeInTheDocument();
    expect(within(dialog).getByText(/PDF/)).toBeInTheDocument();
    expect(h.requests.some((r) => r.method === 'GET' && r.path === `/files/${f.id}`)).toBe(true);
  });
});

describe('Files page: time left', () => {
  it('counts down without a reload, and a file that expires disappears', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const h = renderPage({ files: [file({ name: 'long.pdf' }), file({ name: 'short.pdf', expiresAt: new Date(NOW + 45_000).toISOString() })] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText('short.pdf')).toBeInTheDocument();
    expect(screen.getByText('deleted in less than a minute')).toBeInTheDocument();
    expect(screen.getByText('deleted in 5 h 12 min')).toBeInTheDocument();
    const before = h.requests.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.queryByText('short.pdf')).not.toBeInTheDocument();
    expect(screen.getByText('long.pdf')).toBeInTheDocument();
    expect(screen.getByText('deleted in 5 h 11 min')).toBeInTheDocument();
    // No list call was made for it: only the usage line was read again.
    expect(h.requests.slice(before).map((r) => r.path)).toEqual(['/files/usage']);
  });
});

describe('Files page: adding a file', () => {
  it('uploads with a progress bar that is announced, then lists the file', async () => {
    const stored = file({ name: 'given.pdf', source: 'owner', runId: null, originDomain: null });
    const h = renderPage({ usage: { files: 0, bytes: 0 } });
    await screen.findByText('No files yet');
    pick(picked('given.pdf'));
    const xhr = await sent();
    expect([xhr.method, xhr.url]).toEqual(['POST', '/api/files']);
    const part = xhr.body!.get('file') as File;
    expect(part.name).toBe('given.pdf');
    const uploads = screen.getByRole('list', { name: 'Uploads' });
    const bar = await within(uploads).findByRole('progressbar', { name: 'given.pdf' });
    act(() => xhr.progress(512, 2048));
    await waitFor(() => expect(bar).toHaveAttribute('aria-valuenow', '25'));
    expect(screen.getByTestId('upload-announcement')).toHaveTextContent('given.pdf: 25% uploaded');
    expect(screen.getByTestId('upload-announcement')).toHaveAttribute('aria-live', 'polite');
    act(() => xhr.progress(1600, 2048));
    await waitFor(() => expect(bar).toHaveAttribute('aria-valuenow', '78'));
    act(() => xhr.answer(201, { data: stored }));
    expect(await within(uploads).findByText(/^Added/)).toBeInTheDocument();
    expect(screen.getByTestId('upload-announcement')).toHaveTextContent('given.pdf was added');
    expect(await screen.findByRole('table', { name: 'Files' })).toHaveTextContent('given.pdf');
    await waitFor(() => expect(h.requests.filter((r) => r.path === '/files/usage').length).toBeGreaterThan(1));
    fireEvent.click(within(uploads).getByRole('button', { name: 'Dismiss given.pdf' }));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Uploads' })).not.toBeInTheDocument());
  });

  it('can be cancelled: the request is aborted and nothing is listed', async () => {
    renderPage({ usage: { files: 0, bytes: 0 } });
    await screen.findByText('No files yet');
    pick(picked('big.zip'));
    const xhr = await sent();
    act(() => xhr.progress(100, 2048));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel the upload of big.zip' }));
    expect(xhr.aborted).toBe(true);
    expect(await within(screen.getByRole('list', { name: 'Uploads' })).findByText(/^Cancelled/)).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('uploads several files one after another, and a waiting one can be cancelled', async () => {
    renderPage({ usage: { files: 0, bytes: 0 } });
    await screen.findByText('No files yet');
    pick(picked('one.pdf'), picked('two.pdf'));
    const first = await sent(1);
    expect(FakeXhr.sent).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the upload of two.pdf' }));
    act(() => first.answer(201, { data: file({ name: 'one.pdf', source: 'owner', runId: null }) }));
    await screen.findByRole('table', { name: 'Files' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(FakeXhr.sent).toHaveLength(1);
  });

  it('says FILE_TOO_LARGE in plain words, before sending when the size is known', async () => {
    renderPage({ usage: { files: 0, bytes: 0 } });
    await screen.findByText('No files yet');
    pick(picked('huge.iso', 501 * MB));
    expect(await screen.findByText('This file is too large. The largest file the agent can hold is 500 MB.')).toBeInTheDocument();
    expect(FakeXhr.sent).toHaveLength(0);
    expect(screen.queryByText(/FILE_TOO_LARGE/)).not.toBeInTheDocument();
  });

  it('says FILE_TOO_LARGE in plain words when the server refuses it', async () => {
    renderPage({ usage: { files: 0, bytes: 0 } });
    await screen.findByText('No files yet');
    pick(picked('grew.bin'));
    const xhr = await sent();
    act(() => xhr.answer(413, { code: 'FILE_TOO_LARGE', message: 'server words that are not shown' }));
    expect(await screen.findByText('This file is too large. The largest file the agent can hold is 500 MB.')).toBeInTheDocument();
    expect(screen.queryByText(/server words/)).not.toBeInTheDocument();
    expect(screen.getByTestId('upload-announcement')).toHaveTextContent('grew.bin was not added.');
  });

  it('says QUOTA_EXCEEDED in plain words', async () => {
    renderPage({ usage: { files: 0, bytes: 0 } });
    await screen.findByText('No files yet');
    pick(picked('more.pdf'));
    const xhr = await sent();
    act(() => xhr.answer(409, { code: 'QUOTA_EXCEEDED', message: 'x' }));
    expect(await screen.findByText('Your file storage is full. Delete a file, or wait until one is deleted, then try again.')).toBeInTheDocument();
    expect(screen.queryByText(/QUOTA_EXCEEDED/)).not.toBeInTheDocument();
  });

  it('takes a file dropped on the page', async () => {
    renderPage({ usage: { files: 0, bytes: 0 } });
    await screen.findByText('No files yet');
    const zone = screen.getByTestId('file-drop-zone');
    const dataTransfer = { types: ['Files'], files: [picked('dropped.pdf')] };
    fireEvent.dragEnter(zone, { dataTransfer });
    expect(screen.getByText('Drop the file to give it to your agent')).toBeInTheDocument();
    fireEvent.drop(zone, { dataTransfer });
    const xhr = await sent();
    expect((xhr.body!.get('file') as File).name).toBe('dropped.pdf');
    expect(screen.queryByText('Drop the file to give it to your agent')).not.toBeInTheDocument();
    // Dragged text is not a file.
    fireEvent.drop(zone, { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(FakeXhr.sent).toHaveLength(1);
  });
});

describe('uploadFile', () => {
  it('reads the stored file from the envelope and maps a bare 413 (a proxy) to FILE_TOO_LARGE', async () => {
    const stored = file({ name: 'a.pdf' });
    const ok = uploadFile(picked('a.pdf'));
    FakeXhr.sent[0]!.answer(201, { data: stored });
    await expect(ok).resolves.toEqual(stored);
    const refused = uploadFile(picked('b.pdf'));
    FakeXhr.sent[1]!.answer(413, '<html>Request Entity Too Large</html>');
    await expect(refused).rejects.toMatchObject({ code: 'FILE_TOO_LARGE', status: 413 });
  });

  it('reports a broken connection as FILE_UPLOAD_FAILED and an abort as UPLOAD_CANCELLED', async () => {
    const broken = uploadFile(picked('a.pdf'));
    FakeXhr.sent[0]!.onerror?.();
    await expect(broken).rejects.toMatchObject({ code: 'FILE_UPLOAD_FAILED' });
    const controller = new AbortController();
    const cancelled = uploadFile(picked('b.pdf'), { signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: 'UPLOAD_CANCELLED' });
    expect(FakeXhr.sent[1]!.aborted).toBe(true);
  });
});

describe('Files on the run page', () => {
  const steps = (...files: unknown[]) => [{ args: { files } }];
  function renderRun(setup: Setup & { steps?: { args: Record<string, unknown> | null }[] } = {}) {
    const h = host(setup);
    render(
      <PlatformHostProvider host={h}>
        <ConfirmProvider>
          <MemoryRouter>
            <RunFiles runId={RUN} steps={(setup.steps ?? []) as never} />
            <ToastHost />
          </MemoryRouter>
        </ConfirmProvider>
      </PlatformHostProvider>,
    );
    return h;
  }

  it('shows the stored files with their actions, and the deleted ones as plain lines from the steps', async () => {
    const live = file({ name: 'march.pdf' });
    const h = renderRun({
      files: [live, file({ name: 'other-run.pdf', runId: '33333333-3333-4333-8333-333333333333' })],
      steps: steps({ handle: live.handle, name: 'march.pdf', size: live.size }, { handle: 'file_gone000001', name: MARKUP, size: 2 * MB }),
      responses: { [`DELETE /files/${live.id}`]: null },
    });
    const section = await screen.findByTestId('run-files');
    expect(within(section).getByRole('heading', { name: 'Files' })).toBeInTheDocument();
    expect(h.requests.map((r) => r.path)).toEqual(['/files/usage', `/files?runId=${RUN}&limit=200`]);
    const table = within(section).getByRole('list', { name: 'Files of this run' });
    expect(within(table).getByText('march.pdf')).toBeInTheDocument();
    expect(within(table).queryByText('other-run.pdf')).not.toBeInTheDocument();
    for (const name of ['Details of march.pdf', 'Download march.pdf', 'Delete march.pdf']) expect(within(table).getByRole('button', { name })).toBeInTheDocument();
    // The deleted one: text only, name and size from the step, no link and no action.
    const gone = within(section).getByRole('list', { name: 'Files of this run that are deleted' });
    expect(gone.textContent).toBe(`${MARKUP} · 2 MB · deleted`);
    expect(within(gone).queryByRole('link')).not.toBeInTheDocument();
    expect(within(gone).queryByRole('button')).not.toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
    // Deleting the stored one moves it to the deleted lines.
    fireEvent.click(within(table).getByRole('button', { name: 'Delete march.pdf' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(within(section).queryByRole('list', { name: 'Files of this run' })).not.toBeInTheDocument());
    expect(within(section).getByRole('list', { name: 'Files of this run that are deleted' })).toHaveTextContent('march.pdf · 84 KB · deleted');
  });

  it('moves a file to the deleted lines when it expires, without a reload', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const live = file({ name: 'soon.pdf', expiresAt: new Date(NOW + 20_000).toISOString() });
    renderRun({ files: [live], steps: steps({ handle: live.handle, name: 'soon.pdf', size: live.size }) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByRole('list', { name: 'Files of this run' })).toHaveTextContent('soon.pdf');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.queryByRole('list', { name: 'Files of this run' })).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Files of this run that are deleted' })).toHaveTextContent('soon.pdf · 84 KB · deleted');
  });

  it('shows nothing for a run without files, and nothing without files:read (no call)', async () => {
    const h = renderRun({});
    await waitFor(() => expect(h.requests).toHaveLength(2));
    expect(screen.queryByTestId('run-files')).not.toBeInTheDocument();
    const none = renderRun({ files: [file()], permissions: ['runs:read'] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(none.requests).toEqual([]);
    expect(screen.queryByTestId('run-files')).not.toBeInTheDocument();
  });

  it('makes no list call while files are off, and still names the files the run stored', async () => {
    const h = renderRun({ usage: { enabled: false }, files: [file()], steps: steps({ handle: 'file_gone000001', name: 'old.csv', size: 812 }) });
    expect(await screen.findByRole('list', { name: 'Files of this run that are deleted' })).toHaveTextContent('old.csv · 812 B · deleted');
    expect(h.requests.map((r) => r.path)).toEqual(['/files/usage']);
  });
});

describe('the words', () => {
  it('counts the time left', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    expect(timeLeft(at(5 * 3_600_000 + 12 * 60_000), NOW)).toBe('deleted in 5 h 12 min');
    expect(timeLeft(at(3 * 3_600_000), NOW)).toBe('deleted in 3 h');
    expect(timeLeft(at(12 * 60_000 + 59_000), NOW)).toBe('deleted in 12 min');
    expect(timeLeft(at(30_000), NOW)).toBe('deleted in less than a minute');
    expect(timeLeft(at(76 * 3_600_000 + 60_000), NOW)).toBe('deleted in 3 d 4 h');
    expect(timeLeft(at(48 * 3_600_000), NOW)).toBe('deleted in 2 d');
    expect(timeLeft(at(-1), NOW)).toBe('deleted');
    expect(timeLeft('not a date', NOW)).toBe('deleted');
  });

  it('writes the usage line', () => {
    expect(usageLine({ files: 12, bytes: 310 * MB, quotaBytes: 5120 * MB, keepHours: 24 })).toBe('12 files, 310 MB of 5 GB. Files are deleted 24 hours after they are stored.');
    expect(usageLine({ files: 1, bytes: 0, quotaBytes: 1024 * MB, keepHours: 1 })).toBe('1 file, 0 B of 1 GB. Files are deleted 1 hour after they are stored.');
  });

  it('has plain words for every code, and never the code itself', () => {
    for (const code of ['FILE_NOT_FOUND', 'FILE_EXPIRED', 'FILE_TOO_LARGE', 'QUOTA_EXCEEDED', 'FILES_OFF', 'STORAGE_UNAVAILABLE', 'FILE_LINK_INVALID', 'FILE_UPLOAD_INVALID', 'FILE_UPLOAD_FAILED', 'UPLOAD_CANCELLED', null, 'SOMETHING_NEW']) {
      const text = fileErrorMessage(code, 500 * MB);
      expect(text).not.toMatch(/[A-Z]{3,}_[A-Z]/);
      expect(text.length).toBeGreaterThan(10);
    }
    expect(typeLabel('application/pdf')).toBe('PDF');
    expect(typeLabel('application/x-thing')).toBe('application/x-thing');
  });

  it('reads the files a run stored from its steps, each once', () => {
    const list = [
      { args: { files: [{ handle: 'file_a', name: 'a.pdf', size: 10 }, { name: 'no-handle.txt', size: 5 }] } },
      { args: { file: { id: 'id-b', name: 'b.pdf', size: 20 } } },
      { args: { files: [{ handle: 'file_a', name: 'a.pdf', size: 10 }, { name: '', size: 1 }, 'text', null, { name: 'no-size.bin' }] } },
      { args: null },
      { args: { url: 'https://example.test' } },
    ];
    expect(stepFiles(list)).toEqual([
      { ref: 'file_a', name: 'a.pdf', size: 10 },
      { ref: null, name: 'no-handle.txt', size: 5 },
      { ref: 'id-b', name: 'b.pdf', size: 20 },
      { ref: null, name: 'no-size.bin', size: null },
    ]);
    const stored = [file({ handle: 'file_a' }), file({ name: 'no-handle.txt', size: 5 })];
    expect(deletedStepFiles(list, stored).map((f) => f.name)).toEqual(['b.pdf', 'no-size.bin']);
  });
});

describe('navigation', () => {
  it('has Files as a destination behind files:read, on /files', () => {
    const files = NAVIGATION.destinations.find((d) => d.key === 'files');
    expect(files).toMatchObject({ label: 'Files', path: '/files', permission: 'files:read' });
    expect(NAVIGATION.destinationRoutes?.files).toEqual(['/files']);
  });
});
