// Giving the agent a file (E57.6, #1140): the attach button of the chat composer, the files on a message, the "New run" dialog's
// files, a task's file parameter in the run dialog and in the missing-values form, and the task form's File type.
import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestApiRequest, type TestPlatformHost } from '@marinoscar/platform-web/testing';

// The page's event stream is not under test here.
vi.mock('../live', () => ({ subscribeChat: () => () => undefined, subscribeRun: () => () => undefined, openRunLiveStream: (_i: string, _m: unknown, close: (w: 'fallback') => void) => (queueMicrotask(() => close('fallback')), () => undefined), fetchRunScreenshot: async () => null }));
vi.mock('@marinoscar/platform-web/shell/headless', async (original) => ({ ...(await original<object>()), useShellMainVariant: vi.fn() }));

import { NewRunDialog } from '../components/NewRunDialog';
import type { FormField } from '../components/questions';
import type { AgentFile } from '../files/api';
import { MAX_GIVEN_FILES } from '../files/givenFiles';
import { ChatPage } from '../pages/ChatPage';
import { FormQuestion } from '../taskParams/FormQuestion';
import { ParametersSection } from '../taskParams/ParametersSection';
import { needsRunInputs, useRunInputs, type ParamTask } from '../taskParams/RunInputsDialog';
import { ScheduleValues, scheduleParameters, scheduleValuesOk } from '../taskParams/ScheduleValues';
import { TYPE_LABEL, TYPE_ORDER, cleanParameters, loadSuggestions, saveSuggestions, valueError, type TaskParameter } from '../taskParams/model';
import type { Chat, ChatDetail, ChatMessage } from '../types/chat';
import { ConfirmProvider, ToastHost, dismissToast } from '../ui';
import { mockViewport } from './matchMedia';
import { POLICY_READS } from './policyFixtures';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const MB = 1024 * 1024;
const CHAT_ID = '88888888-8888-4888-8888-888888888888';
const NEW_ID = '88888888-8888-4888-8888-88888888888f';
const FILE_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHAT_PERMS = ['chat:read', 'chat:write', 'runs:read', 'runs:write', 'agent_policies:read', 'fleet:read'];
const FILE_PERMS = ['files:read', 'files:write'];
const USAGE = { enabled: true, files: 0, bytes: 0, quotaUsedBytes: 0, quotaBytes: 5120 * MB, maxFileBytes: 500 * MB, keepHours: 24 };
const MARKUP = '<img src=x onerror="alert(1)">.pdf';

const stored = (over: Partial<AgentFile> = {}): AgentFile => ({
  id: FILE_ID,
  handle: 'file_aaaaaaaa00',
  name: 'invoice.pdf',
  contentType: 'application/pdf',
  mismatch: false,
  size: 84 * 1024,
  sha256: 'ab'.repeat(32),
  source: 'owner',
  runId: null,
  chatId: null,
  originDomain: null,
  state: 'ready',
  failureCode: null,
  createdAt: '2026-11-29T12:00:00.000Z',
  expiresAt: '2026-11-30T12:00:00.000Z',
  ...over,
});

// ---- A fake XMLHttpRequest: the upload's transport, driven by the test ----

class FakeXhr {
  static sent: FakeXhr[] = [];
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  responseText = '';
  url = '';
  body: FormData | null = null;
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader() {}
  send(body: FormData) {
    this.body = body;
    FakeXhr.sent.push(this);
  }
  abort() {
    this.onabort?.();
  }
  answer(status: number, body: unknown) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}
const picked = (name: string, size = 2048, type = 'application/pdf') => {
  const f = new File(['x'], name, { type });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};
const pick = (scope: HTMLElement | null, ...files: File[]) => fireEvent.change(scope ? within(scope).getByTestId('file-picker-input') : screen.getByTestId('file-picker-input'), { target: { files } });
/**
 * The chosen file of a file parameter, once the form holds its id. The field shows the file in one render and hands its id to the form
 * in an effect after it (`FileParameterField`): a click on Start or Send between the two found the field still empty, and the wait
 * that followed never ended (it failed so on main and on the pull requests after #1140; seen in #1148). `act` lets that effect run.
 */
const chosenFile = async (scope: HTMLElement): Promise<HTMLElement> => {
  const el = await within(scope).findByTestId('file-param-chosen');
  await act(async () => undefined);
  return el;
};
const upload = async (count = 1) => {
  await waitFor(() => expect(FakeXhr.sent).toHaveLength(count));
  return FakeXhr.sent[count - 1]!;
};

let restoreViewport: (() => void) | null = null;
beforeAll(() => {
  Element.prototype.scrollTo = () => undefined;
});
beforeEach(() => {
  FakeXhr.sent = [];
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  window.localStorage.clear();
});
afterEach(() => {
  restoreViewport?.();
  restoreViewport = null;
  vi.unstubAllGlobals();
  dismissToast();
});

const sent = (host: TestPlatformHost, method: string, path: string) => host.requests.filter((r) => r.method === method && r.path === path);

// ---- The chat ---------------------------------------------------------------------------------------------------------------------------

const base: Chat = { id: CHAT_ID, title: 'Vendor portal', status: 'active', profile: 'default', hostId: null, hostFallback: true, policyId: null, allowedDomains: [], confirmRiskyActions: true, lastMessageAt: '2026-11-17T10:05:00Z', createdAt: '2026-11-17T10:00:00Z', updatedAt: '2026-11-17T10:05:00Z' };
const message = (seq: number, over: Partial<ChatMessage> = {}): ChatMessage => ({ id: `m${seq}`, seq, role: 'user', kind: 'text', text: `message ${seq}`, runId: null, meta: null, createdAt: '2026-11-17T10:00:00Z', ...over });
const detail = (messages: ChatMessage[]): ChatDetail => ({ ...base, messages, hasMore: false, liveRun: null, thinking: false });

function mountChat({ entry = `/chat/${CHAT_ID}`, permissions = [...CHAT_PERMS, ...FILE_PERMS], usage = {}, messages = [message(1, { text: 'Hello' })], width = 1440 }: { entry?: string; permissions?: string[]; usage?: Record<string, unknown>; messages?: ChatMessage[]; width?: number } = {}): TestPlatformHost {
  restoreViewport = mockViewport(width);
  let seq = 100;
  const host = createTestPlatformHost({
    permissions,
    responses: {
      ...POLICY_READS,
      'GET /fleet/hosts': [],
      'GET /files/usage': { ...USAGE, ...usage },
      'GET /chats': { items: [], nextCursor: null },
      [`GET /chats/${CHAT_ID}`]: detail(messages),
      [`GET /chats/${NEW_ID}`]: detail([message(1, { text: 'Upload this' })]),
      'POST /chats': { ...base, id: NEW_ID, title: '' },
      [`POST /chats/${CHAT_ID}/messages`]: (req: TestApiRequest) => message(++seq, { text: (req.body as { text: string }).text }),
      [`POST /chats/${NEW_ID}/messages`]: (req: TestApiRequest) => message(1, { text: (req.body as { text: string }).text }),
    },
  });
  render(
    <PlatformHostProvider host={host}>
      <MemoryRouter initialEntries={[entry]}>
        <ConfirmProvider>
          <Routes>
            <Route path="/chat/new" element={<ChatPage />} />
            <Route path="/chat/:id" element={<ChatPage />} />
            <Route path="/files" element={<div>files page</div>} />
          </Routes>
        </ConfirmProvider>
        <ToastHost />
      </MemoryRouter>
    </PlatformHostProvider>,
  );
  return host;
}
const composer = () => screen.getByRole('textbox', { name: 'Message' });
const type = (text: string) => fireEvent.change(composer(), { target: { value: text } });
/** Open the composer's "+" menu (#1603) and find a row of it, or null when it is not offered. */
const optionsRow = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: /^Chat options/ }));
  const menu = await screen.findByRole('menu', { name: 'Chat options' });
  return within(menu).queryByRole('menuitem', { name });
};
const closeOptions = () => fireEvent.keyDown(screen.getByRole('menu', { name: 'Chat options' }), { key: 'Escape' });
/** Attach through "+" → "Attach a file" on a desktop width, the way the owner does. */
const attachRow = async () => {
  const row = await waitFor(async () => {
    const found = await optionsRow('Attach a file');
    if (!found) {
      closeOptions();
      throw new Error('no attach row yet');
    }
    return found;
  });
  return row;
};

describe('attaching a file in the chat', () => {
  it('uploads the picked file, holds Send until it is stored, and sends its id with the message', async () => {
    const host = mountChat();
    const attach = await attachRow();
    expect(attach).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(attach);
    type('Upload this to the portal');
    pick(null, picked('invoice.pdf'));
    const xhr = await upload();
    expect(xhr.url).toContain('/files');
    expect((xhr.body!.get('file') as File).name).toBe('invoice.pdf');
    // Still going up: the message would leave the file out, so Send waits and says why.
    const list = await screen.findByRole('list', { name: 'Files attached to your message' });
    expect(within(list).getByText('invoice.pdf')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(sent(host, 'POST', `/chats/${CHAT_ID}/messages`)).toHaveLength(0);

    xhr.answer(201, { data: stored() });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
    expect(within(list).getByText(/^Added · 2 KB/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sent(host, 'POST', `/chats/${CHAT_ID}/messages`)).toHaveLength(1));
    expect(sent(host, 'POST', `/chats/${CHAT_ID}/messages`)[0]!.body).toEqual({ text: 'Upload this to the portal', fileIds: [FILE_ID] });
    // Sent: the composer starts over; the file itself stays in the owner's storage (nothing deletes it).
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Files attached to your message' })).not.toBeInTheDocument());
    expect(composer()).toHaveValue('');
    expect(host.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);

    // The next message carries no file.
    type('Thanks');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sent(host, 'POST', `/chats/${CHAT_ID}/messages`)).toHaveLength(2));
    expect(sent(host, 'POST', `/chats/${CHAT_ID}/messages`)[1]!.body).toEqual({ text: 'Thanks' });
  });

  it('a file removed before sending is not sent, and a failed upload says why in plain words', async () => {
    const host = mountChat();
    await attachRow();
    closeOptions();
    pick(null, picked('invoice.pdf'), picked('huge.zip', 600 * MB));
    // Too large is refused here, never sent.
    expect(await screen.findByText('This file is too large. The largest file the agent can hold is 500 MB.')).toBeInTheDocument();
    (await upload()).answer(201, { data: stored() });
    await screen.findByText(/^Added/);
    fireEvent.click(screen.getByRole('button', { name: 'Remove invoice.pdf' }));
    type('Never mind the file');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sent(host, 'POST', `/chats/${CHAT_ID}/messages`)).toHaveLength(1));
    expect(sent(host, 'POST', `/chats/${CHAT_ID}/messages`)[0]!.body).toEqual({ text: 'Never mind the file' });
    expect(FakeXhr.sent).toHaveLength(1);
  });

  it('the first message of a new chat carries its files too', async () => {
    const host = mountChat({ entry: '/chat/new' });
    await attachRow();
    closeOptions();
    pick(null, picked('invoice.pdf'));
    (await upload()).answer(201, { data: stored() });
    await screen.findByText(/^Added/);
    type('Upload this');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sent(host, 'POST', `/chats/${NEW_ID}/messages`)).toHaveLength(1));
    expect(sent(host, 'POST', `/chats/${NEW_ID}/messages`)[0]!.body).toEqual({ text: 'Upload this', fileIds: [FILE_ID] });
  });

  it('has no attach button without the permission to add files, or while files are switched off, and asks the server nothing then', async () => {
    const without = mountChat({ permissions: CHAT_PERMS });
    await screen.findByRole('textbox', { name: 'Message' });
    expect(await optionsRow('Attach a file')).toBeNull();
    expect(sent(without, 'GET', '/files/usage')).toHaveLength(0);
  });

  it('hides the attach button while files are switched off', async () => {
    const host = mountChat({ usage: { enabled: false } });
    await waitFor(() => expect(sent(host, 'GET', '/files/usage')).toHaveLength(1));
    expect(await optionsRow('Attach a file')).toBeNull();
  });

  it(`takes at most ${MAX_GIVEN_FILES} files and says how many were left out`, async () => {
    mountChat();
    await attachRow();
    closeOptions();
    pick(null, ...Array.from({ length: MAX_GIVEN_FILES + 2 }, (_, i) => picked(`f${i}.pdf`)));
    expect(await screen.findByText(`At most ${MAX_GIVEN_FILES} files at once. 2 files were left out.`)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Files attached to your message' })).getAllByRole('listitem')).toHaveLength(MAX_GIVEN_FILES);
  });

  it('shows the files of a message as text chips, and a deleted one as deleted', async () => {
    mountChat({
      messages: [
        message(1, { text: 'Upload these', files: [{ id: FILE_ID, handle: 'file_aaaaaaaa00', name: MARKUP, contentType: 'application/pdf', size: 84 * 1024, gone: false }, { id: 'aaaaaaaa-0000-4000-8000-000000000002', handle: 'file_aaaaaaaa01', name: null, contentType: null, size: null, gone: true }] }),
        message(2, { role: 'assistant', text: 'On it.' }),
      ],
    });
    const files = await screen.findByRole('list', { name: 'Attached files' });
    // The name is text: no element is made from it.
    expect(within(files).getByText(`${MARKUP} · 84 KB`)).toBeInTheDocument();
    expect(files.querySelector('img')).toBeNull();
    expect(within(files).getByRole('link', { name: `${MARKUP} · 84 KB` })).toHaveAttribute('href', '/files');
    expect(within(files).getByText('File deleted')).toBeInTheDocument();
    expect(screen.getAllByRole('list', { name: 'Attached files' })).toHaveLength(1);
  });

  it('on a phone, "+" offers Camera, Photos and Files; the camera opens the device camera', async () => {
    mountChat({ width: 360 });
    await waitFor(async () => {
      if (!(await optionsRow('Camera'))) {
        closeOptions();
        throw new Error('no camera row yet');
      }
    });
    const menu = screen.getByRole('menu', { name: 'Chat options' });
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(expect.arrayContaining(['Camera', 'Photos', 'Files']));
    expect(within(menu).queryByRole('menuitem', { name: 'Attach a file' })).not.toBeInTheDocument();
    const camera = screen.getByTestId('camera-picker-input');
    expect(camera).toHaveAttribute('capture', 'environment');
    expect(camera).toHaveAttribute('accept', 'image/*');
    expect(screen.getByTestId('photos-picker-input')).toHaveAttribute('accept', 'image/*');
    expect(screen.getByTestId('photos-picker-input')).not.toHaveAttribute('capture');
    const click = vi.spyOn(camera, 'click');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Camera' }));
    expect(click).toHaveBeenCalled();
    // Photos and the camera feed the same files as Files does.
    fireEvent.change(camera, { target: { files: [picked('meter.jpg', 4096, 'image/jpeg')] } });
    const tray = await screen.findByRole('list', { name: 'Files attached to your message' });
    expect(within(tray).getByRole('img', { name: 'meter.jpg' })).toBeInTheDocument();
  });

  it('on a desktop, "+" offers "Attach a file" only', async () => {
    mountChat();
    const row = await attachRow();
    const menu = screen.getByRole('menu', { name: 'Chat options' });
    expect(row).toBeInTheDocument();
    expect(within(menu).queryByRole('menuitem', { name: 'Camera' })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('menuitem', { name: 'Photos' })).not.toBeInTheDocument();
  });

  it('shows an image as a thumbnail and another file as a chip in the tray inside the pill; attachments never light the dot', async () => {
    mountChat();
    await attachRow();
    closeOptions();
    pick(null, picked('meter.png', 4096, 'image/png'), picked('bill.pdf'));
    const tray = await screen.findByRole('list', { name: 'Files attached to your message' });
    expect(within(screen.getByRole('form', { name: 'Send a message' })).getByRole('list', { name: 'Files attached to your message' })).toBe(tray);
    expect(within(tray).getByRole('img', { name: 'meter.png' })).toBeInTheDocument();
    expect(within(tray).getByText('bill.pdf')).toBeInTheDocument();
    expect(within(tray).getByRole('button', { name: 'Cancel the upload of meter.png' })).toBeInTheDocument();
    (await upload()).answer(201, { data: stored() });
    expect(await within(tray).findByRole('button', { name: 'Remove meter.png' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chat options' })).toBeInTheDocument();
    expect(screen.queryByTestId('chat-options-dot')).not.toBeInTheDocument();
  });
});

// ---- The "New run" dialog ---------------------------------------------------------------------------------------------------------------

function mountNewRun(permissions = ['runs:write', ...FILE_PERMS], usage: Record<string, unknown> = {}) {
  const host = createTestPlatformHost({ permissions, responses: { ...POLICY_READS, 'GET /fleet/hosts': [], 'GET /files/usage': { ...USAGE, ...usage }, 'POST /runs': { id: 'run-1' } } });
  const onStarted = vi.fn();
  render(
    <PlatformHostProvider host={host}>
      <MemoryRouter>
        <NewRunDialog open onClose={() => undefined} onStarted={onStarted} />
      </MemoryRouter>
    </PlatformHostProvider>,
  );
  return { host, onStarted };
}

describe('files in the New run dialog', () => {
  it('uploads the added file and starts the run with its id', async () => {
    const { host, onStarted } = mountNewRun();
    const dialog = await screen.findByRole('dialog', { name: 'New run' });
    const section = await within(dialog).findByRole('region', { name: 'Files for the agent' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /^Goal/ }), { target: { value: 'Upload the invoice to the portal' } });
    pick(section, picked('invoice.pdf'));
    const xhr = await upload();
    // Start waits for the upload.
    expect(within(dialog).getByRole('button', { name: 'Start' })).toBeDisabled();
    xhr.answer(201, { data: stored() });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Start' })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-1'));
    expect(sent(host, 'POST', '/runs')[0]!.body).toEqual({ goal: 'Upload the invoice to the portal', profile: 'default', fileIds: [FILE_ID] });
  });

  it('a run without a file is started exactly as before, and the section is absent without the permission', async () => {
    const { host } = mountNewRun(['runs:write']);
    const dialog = await screen.findByRole('dialog', { name: 'New run' });
    expect(within(dialog).queryByRole('region', { name: 'Files for the agent' })).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByRole('textbox', { name: /^Goal/ }), { target: { value: 'Look up the weather' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(sent(host, 'POST', '/runs')).toHaveLength(1));
    expect(sent(host, 'POST', '/runs')[0]!.body).toEqual({ goal: 'Look up the weather', profile: 'default' });
  });
});

// ---- A task's file parameter ------------------------------------------------------------------------------------------------------------

const FILE_PARAM: TaskParameter = { key: 'invoice', label: 'Invoice', type: 'file', required: true };
const FILE_TASK: ParamTask = { id: 'task-file', name: 'Upload an invoice', parameters: [FILE_PARAM, { key: 'note', label: 'Note', type: 'text', required: true }] };

function Harness({ task, start }: { task: ParamTask; start: (inputs: Record<string, string> | undefined) => Promise<{ id: string }> }) {
  const { ask, dialog } = useRunInputs();
  const [result, setResult] = useState('none');
  return (
    <>
      <button onClick={() => void ask(task, start).then((r) => setResult(r ? `started ${r.id}` : 'cancelled'))}>Run now</button>
      <output aria-label="result">{result}</output>
      {dialog}
    </>
  );
}
function withHost(ui: React.ReactNode, permissions = FILE_PERMS, usage: Record<string, unknown> = {}) {
  const host = createTestPlatformHost({ permissions, responses: { 'GET /files/usage': { ...USAGE, ...usage } } });
  render(<PlatformHostProvider host={host}>{ui}</PlatformHostProvider>);
  return host;
}

describe('a file parameter in the run dialog', () => {
  it('asks for the file, uploads it, and starts the run with its id as the value', async () => {
    const start = vi.fn(async (_inputs?: Record<string, string>) => ({ id: 'run-1' }));
    withHost(<Harness task={FILE_TASK} start={start} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    const dialog = await screen.findByRole('dialog', { name: 'Run “Upload an invoice”' });
    const field = within(dialog).getByRole('group', { name: /^Invoice/ });
    expect(within(field).getByText('The agent is given this file. It is deleted from your files after a day.')).toBeInTheDocument();

    // Required: nothing starts without it, and the field says so.
    fireEvent.change(within(dialog).getByRole('textbox', { name: /^Note/ }), { target: { value: 'March' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    expect(await within(field).findByText('Choose a file', { selector: 'p' })).toBeInTheDocument();
    expect(start).not.toHaveBeenCalled();

    pick(field, picked('invoice.pdf'));
    (await upload()).answer(201, { data: stored() });
    const chosen = await chosenFile(field);
    expect(chosen).toHaveTextContent('invoice.pdf');
    expect(chosen).toHaveTextContent('84 KB');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0]![0]).toEqual({ invoice: FILE_ID, note: 'March' });
    // A file is never offered again as a suggestion: its id names nothing a day later.
    expect(loadSuggestions('task-file')).toEqual({ note: ['March'] });
  });

  it('Remove clears the field, and another file can be chosen', async () => {
    const start = vi.fn(async (_inputs?: Record<string, string>) => ({ id: 'run-1' }));
    withHost(<Harness task={{ ...FILE_TASK, parameters: [FILE_PARAM] }} start={start} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    const field = within(await screen.findByRole('dialog')).getByRole('group', { name: /^Invoice/ });
    pick(field, picked('wrong.pdf'));
    (await upload()).answer(201, { data: stored({ name: 'wrong.pdf' }) });
    fireEvent.click(await within(field).findByRole('button', { name: 'Remove wrong.pdf' }));
    await waitFor(() => expect(within(field).queryByTestId('file-param-chosen')).not.toBeInTheDocument());
    pick(field, picked('invoice.pdf'));
    (await upload(2)).answer(201, { data: stored({ id: 'aaaaaaaa-0000-4000-8000-000000000009' }) });
    await chosenFile(field);
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0]![0]).toEqual({ invoice: 'aaaaaaaa-0000-4000-8000-000000000009' });
  });

  it('an optional file is still offered when the task runs, and the run starts without one', async () => {
    const optional: ParamTask = { id: 'task-opt', name: 'Maybe a file', parameters: [{ ...FILE_PARAM, required: false }] };
    expect(needsRunInputs(optional)).toBe(true);
    expect(needsRunInputs({ parameters: [{ key: 'a', label: 'A', type: 'text', required: false }] })).toBe(false);
    const start = vi.fn(async (_inputs?: Record<string, string>) => ({ id: 'run-1' }));
    withHost(<Harness task={optional} start={start} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Optional')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith({}));
  });

  it('says so when files are switched off, instead of a button that cannot work', async () => {
    withHost(<Harness task={{ ...FILE_TASK, parameters: [FILE_PARAM] }} start={async () => ({ id: 'r' })} />, FILE_PERMS, { enabled: false });
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Files are switched off by the administrator.')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Invoice: choose a file' })).not.toBeInTheDocument();
  });
});

describe('a file field in the missing-values form', () => {
  it('uploads the chosen file and answers with its id', async () => {
    const fields: FormField[] = [{ key: 'invoice', label: 'Invoice', type: 'file', required: true }];
    const onSubmit = vi.fn(async () => undefined);
    withHost(<FormQuestion fields={fields} onSubmit={onSubmit} />);
    const form = screen.getByRole('form', { name: 'A few details to start' });
    fireEvent.click(within(form).getByRole('button', { name: 'Send' }));
    expect(await within(form).findByText('Choose a file', { selector: 'p' })).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
    pick(form, picked('invoice.pdf'));
    (await upload()).answer(201, { data: stored() });
    await chosenFile(form);
    fireEvent.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ outcome: 'completed', fields: { invoice: FILE_ID } }));
    // Two form rounds and an upload: over vitest's 5 s default on a loaded CI runner (it failed there at 5.1 s, #1151).
  }, 15_000);
});

// ---- The task form's File type ----------------------------------------------------------------------------------------------------------

describe('the File type in the task form', () => {
  it('is a type like the others, with no saved value, no limits and no Sensitive switch', () => {
    expect(TYPE_ORDER).toContain('file');
    expect(TYPE_LABEL.file).toBe('File');
    const onChange = vi.fn();
    render(<ParametersSection parameters={[FILE_PARAM]} onChange={onChange} memories={[]} />);
    const row = screen.getByRole('group', { name: 'Parameter Invoice' });
    expect(within(row).getByTestId('file-param-note')).toHaveTextContent('A file is asked for each time the task runs, and the agent is given it. Files are deleted after a day, so a file has no saved value, and a task that requires one cannot run on a schedule.');
    expect(within(row).queryByRole('switch', { name: 'Sensitive' })).not.toBeInTheDocument();
    expect(within(row).queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(within(row).getByRole('switch', { name: 'Required' })).toBeChecked();
  });

  it('choosing File drops a saved value, the limits and Sensitive', () => {
    const onChange = vi.fn();
    render(<ParametersSection parameters={[{ key: 'invoice', label: 'Invoice', type: 'text', required: true, default: { value: 'x' }, constraints: { maxLength: 5 } }]} onChange={onChange} memories={[]} />);
    fireEvent.mouseDown(within(screen.getByRole('group', { name: 'Parameter Invoice' })).getByRole('combobox', { name: 'Type' }));
    fireEvent.click(screen.getByRole('option', { name: 'File' }));
    expect(onChange).toHaveBeenCalledWith('invoice', { key: 'invoice', label: 'Invoice', type: 'file', required: true });
    // And what is saved never carries one.
    expect(cleanParameters([{ ...FILE_PARAM, default: { value: 'file_0123456789' }, sensitive: true, constraints: { maxLength: 3 }, help: ' The March invoice ' }])).toEqual([{ ...FILE_PARAM, help: 'The March invoice' }]);
  });

  it('checks a file value by its shape, and never keeps one as a suggestion', () => {
    expect(valueError(FILE_PARAM, '')).toBe('Choose a file');
    expect(valueError({ ...FILE_PARAM, required: false }, '')).toBeNull();
    expect(valueError(FILE_PARAM, FILE_ID)).toBeNull();
    expect(valueError(FILE_PARAM, 'file_0a1b2c3d4e')).toBeNull();
    expect(valueError(FILE_PARAM, '/etc/passwd')).toBe('Choose a file');
    saveSuggestions('t', [FILE_PARAM], { invoice: FILE_ID });
    expect(loadSuggestions('t')).toEqual({});
  });

  it('a schedule cannot supply a required file: the editor says so and does not offer a field for it', () => {
    expect(scheduleParameters([FILE_PARAM])).toEqual([]);
    expect(scheduleValuesOk([FILE_PARAM], {}, true)).toBe(false);
    expect(scheduleValuesOk([FILE_PARAM], {}, false)).toBe(true);
    expect(scheduleValuesOk([{ ...FILE_PARAM, required: false }], {}, true)).toBe(true);
    render(<ScheduleValues parameters={[FILE_PARAM]} inputs={{}} onChange={() => undefined} enabled />);
    expect(screen.getByRole('alert')).toHaveTextContent('This task needs a file (Invoice), which is given when the task runs and deleted after a day, so it cannot run on a schedule. Run it yourself and add the file, or make the file optional.');
    expect(screen.queryByRole('group', { name: /^Invoice/ })).not.toBeInTheDocument();
  });
});
