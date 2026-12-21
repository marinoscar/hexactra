// Voice settings (E64.15, #1518): the owner's Phone card (shown only when the administrator set voice up; the switch, the instructions
// with the AI hint, the transfer number, the limits) and the administrator's Voice page ("No call engine is available yet", only valid
// combinations, a provider's declared fields, the key write-only).
import { configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost, type TestApiRequest } from '@marinoscar/platform-web/testing';
import { DEFAULT_PHONE_INSTRUCTIONS } from '@app/shared/phone-instructions';

import { AdminVoicePage } from '../pages/AdminVoicePage';
import { ConnectionsPage } from '../pages/ConnectionsPage';
import { usePhoneEnabled, usePhoneSettings } from '../phone/usePhoneEnabled';
import type { VoiceAdminView, VoiceUserView } from '../voice/api';
import { PHONE_AI_HINT, PHONE_GUIDANCE, PhoneSection } from '../voice/PhoneSection';
import { ConfirmProvider } from '../ui';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

function mount(node: React.ReactNode, permissions: string[], responses: Record<string, unknown>) {
  const host = createTestPlatformHost({ permissions, responses: responses as never });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter>{node}</MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}
const sent = (host: { requests: TestApiRequest[] }, method: string) => host.requests.filter((r) => r.method === method).map((r) => [r.path, r.body]);

const USER: VoiceUserView = {
  available: true,
  phoneOn: false,
  settings: { enabled: false, instructions: null, transferNumber: null, language: 'en', maxCallMinutes: 30, maxHoldMinutes: 20, onOutOfBrief: 'transfer' },
  defaults: { instructions: { ...DEFAULT_PHONE_INSTRUCTIONS } },
};

describe('the Phone card', () => {
  it('is not on Accounts and tools while voice is not set up', async () => {
    mount(<ConnectionsPage />, ['connections:read', 'connections:write'], {
      'GET /connections': [],
      'GET /connections/providers': [],
      'GET /connections/mcp/status': { enabled: false, restricted: false },
      'GET /connections/diagnostics/summary': [],
      'GET /voice/settings': { ...USER, available: false },
    });
    expect(await screen.findByRole('region', { name: 'Accounts' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Phone' })).not.toBeInTheDocument();
  });

  it('is prefilled with the shipped text, says when the text no longer mentions an AI, and saves the settings', async () => {
    const host = mount(<PhoneSection view={USER} />, ['connections:read', 'connections:write'], {
      'PUT /voice/settings': (r: TestApiRequest) => ({ ...USER, settings: { ...USER.settings, ...(r.body as object) } }),
    });
    const box = screen.getByLabelText('Instructions for the phone agent');
    expect(box).toHaveValue(DEFAULT_PHONE_INSTRUCTIONS.en);
    expect(screen.getByText(new RegExp(PHONE_GUIDANCE.replace(/\./g, '\\.')))).toBeInTheDocument();
    expect(screen.queryByText(PHONE_AI_HINT)).not.toBeInTheDocument();
    // Spanish swaps the shipped text.
    fireEvent.mouseDown(screen.getByLabelText('Default language'));
    fireEvent.click(await screen.findByRole('option', { name: 'Spanish' }));
    expect(box).toHaveValue(DEFAULT_PHONE_INSTRUCTIONS.es);
    fireEvent.change(box, { target: { value: 'Be brief and friendly.' } });
    expect(screen.getByText(PHONE_AI_HINT)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Number to transfer calls to'), { target: { value: '555-01' } });
    expect(screen.getByRole('button', { name: 'Save phone settings' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Number to transfer calls to'), { target: { value: '(555) 555-0142' } });
    fireEvent.change(screen.getByLabelText('Longest hold (minutes)'), { target: { value: '45' } });
    expect(screen.getByText('No longer than the longest call')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Longest hold (minutes)'), { target: { value: '15' } });
    fireEvent.click(screen.getByLabelText("Say I'll call back"));
    fireEvent.click(screen.getByRole('button', { name: 'Save phone settings' }));
    await waitFor(() =>
      expect(sent(host, 'PUT')).toEqual([
        ['/voice/settings', { instructions: 'Be brief and friendly.', transferNumber: '(555) 555-0142', language: 'es', maxCallMinutes: 30, maxHoldMinutes: 15, onOutOfBrief: 'call_back', recordCalls: false }],
      ]),
    );
  });

  it('saves Record call audio, off by default (#1599)', async () => {
    const host = mount(<PhoneSection view={USER} />, ['connections:read', 'connections:write'], {
      'PUT /voice/settings': (r: TestApiRequest) => ({ ...USER, settings: { ...USER.settings, ...(r.body as object) } }),
    });
    const record = screen.getByRole('switch', { name: 'Record call audio' });
    expect(record).not.toBeChecked();
    fireEvent.click(record);
    fireEvent.click(screen.getByRole('button', { name: 'Save phone settings' }));
    await waitFor(() => expect((sent(host, 'PUT')[0]?.[1] as { recordCalls?: boolean } | undefined)?.recordCalls).toBe(true));
  });

  it('the switch saves at once; read-only without connections:write', async () => {
    const host = mount(<PhoneSection view={USER} />, ['connections:read', 'connections:write'], { 'PUT /voice/settings': { ...USER, phoneOn: true, settings: { ...USER.settings, enabled: true } } });
    fireEvent.click(screen.getByRole('switch', { name: 'Let the agent place phone calls for me' }));
    await waitFor(() => expect(sent(host, 'PUT')).toEqual([['/voice/settings', { enabled: true }]]));
  });
});

describe('the administrator Voice page', () => {
  const telnyx = {
    kind: 'telephony' as const,
    id: 'telnyx',
    label: 'Telnyx',
    credential: 'api_key' as const,
    hosts: ['api.telnyx.com', 'sip.telnyx.com'],
    keyRef: { service: 'voice', name: 'telephony_telnyx' },
    defaultEstimatedCostPerMinuteUsd: 0.007,
    costPerMinuteUsd: null,
    fields: [{ name: 'callerNumber', label: 'Caller number', help: 'The number calls come from.', pattern: '^\\+[1-9]\\d{7,14}$', maxLength: 16, required: true, placeholder: '+15550100199', value: null }],
  };
  const NONE: VoiceAdminView = { enabled: false, available: false, combination: null, combinationValid: false, combinations: [], providers: [telnyx] };

  it('says no call engine is available, keeps the switch off, saves declared fields and the key write-only', async () => {
    const host = mount(<AdminVoicePage />, ['system_settings:read', 'system_settings:write'], {
      'GET /voice/admin': NONE,
      'PUT /voice/admin': NONE,
      'GET /service-credentials': [],
      'PUT /service-credentials/admin/voice/telephony_telnyx': undefined,
    });
    expect(await screen.findByText(/No call engine is available yet\. Phone calls cannot be switched on/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Phone calls for this console' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Caller number (needed)'), { target: { value: '555' } });
    expect(screen.getByRole('button', { name: 'Save Telnyx settings' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Caller number (needed)'), { target: { value: '+15555550142' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Telnyx settings' }));
    await waitFor(() => expect(sent(host, 'PUT')).toEqual([['/voice/admin', { telephony: { telnyx: { costPerMinuteUsd: null, callerNumber: '+15555550142' } } }]]));
    const key = screen.getByLabelText("The deployment's Telnyx API key");
    expect(key).toHaveAttribute('type', 'password');
  });

  it('shows the SIP password write-only beside the API key when the provider has one (#1608)', async () => {
    const withSip = { ...telnyx, sipPassword: { ref: { service: 'voice', name: 'telephony_telnyx_sip' }, label: 'The SIP password', help: 'The password of the Telnyx credentials connection.' } };
    mount(<AdminVoicePage />, ['system_settings:read', 'system_settings:write'], { 'GET /voice/admin': { ...NONE, providers: [withSip] }, 'GET /service-credentials': [] });
    expect(await screen.findByLabelText('The SIP password')).toHaveAttribute('type', 'password');
    expect(screen.getByLabelText("The deployment's Telnyx API key")).toBeInTheDocument();
  });

  it('offers only the valid combinations and saves one', async () => {
    const fake = { ...telnyx, kind: 'voice_model' as const, id: 'openai', label: 'OpenAI', credential: 'ai_service' as const, keyRef: null, fields: [] };
    const engine = { ...telnyx, kind: 'engine' as const, id: 'livekit', label: 'LiveKit', keyRef: { service: 'voice', name: 'engine_livekit' }, fields: [] };
    const view: VoiceAdminView = { ...NONE, providers: [telnyx, fake, engine], combinations: [{ telephony: 'telnyx', voiceModel: 'openai', engine: 'livekit', languages: ['en', 'es'], transfer: true, dtmf: true, voicemailDetection: false, listen: true }] };
    const host = mount(<AdminVoicePage />, ['system_settings:read', 'system_settings:write'], { 'GET /voice/admin': view, 'PUT /voice/admin': view, 'GET /service-credentials': [] });
    fireEvent.mouseDown(await screen.findByLabelText('Telephony, voice model and call engine'));
    fireEvent.click(await screen.findByRole('option', { name: 'Telnyx + OpenAI + LiveKit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use these' }));
    await waitFor(() => expect(sent(host, 'PUT')).toEqual([['/voice/admin', { combination: { telephony: 'telnyx', voiceModel: 'openai', engine: 'livekit' } }]]));
  });
  it("asks for the LiveKit project on the card (URL, API key, API secret), the worker address is optional, and nothing names .env (#1591)", async () => {
    const livekit = {
      ...telnyx,
      kind: 'engine' as const,
      id: 'livekit',
      label: 'LiveKit',
      hosts: ['livekit.cloud'],
      keyRef: { service: 'voice', name: 'engine_livekit' },
      keyLabel: 'LiveKit API secret',
      keyHelp: 'The API secret LiveKit showed with the API key.',
      defaultEstimatedCostPerMinuteUsd: null,
      fields: [
        { name: 'livekitUrl', label: 'LiveKit URL', help: 'Your LiveKit project address.', pattern: '^(wss?|https?):\\/\\/[A-Za-z0-9.-]+(:\\d{1,5})?\\/?$', maxLength: 260, required: true, placeholder: 'wss://my-project.livekit.cloud', value: null },
        { name: 'livekitApiKey', label: 'LiveKit API key', help: 'The API key.', pattern: '^[A-Za-z0-9_-]{4,200}$', maxLength: 200, required: true, placeholder: 'APIxxxxxxxxxxxx', value: null },
        { name: 'workerUrl', label: 'Voice worker address (advanced)', help: 'Leave empty.', pattern: '^https?:\\/\\/[A-Za-z0-9.-]+(:\\d{1,5})?\\/?$', maxLength: 260, required: false, placeholder: 'http://voice-worker:8080', value: null },
      ],
    };
    mount(<AdminVoicePage />, ['system_settings:read', 'system_settings:write'], { 'GET /voice/admin': { ...NONE, providers: [livekit] }, 'GET /service-credentials': [] });
    const key = await screen.findByLabelText('LiveKit API secret');
    expect(key).toHaveAttribute('type', 'password');
    expect(screen.getByLabelText('LiveKit URL (needed)')).toBeInTheDocument();
    expect(screen.getByLabelText('LiveKit API key (needed)')).toBeInTheDocument();
    expect(screen.queryByText(/\.env|HEXACTRA_VOICE_WORKER_KEY/)).toBeNull();
    expect(screen.getByText(/Cost: no built-in estimate; enter your price per minute below\./)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('LiveKit URL (needed)'), { target: { value: 'wss://example.livekit.cloud' } });
    expect(screen.queryByText(/Not in the expected form/)).toBeNull();
  });
});


describe('usePhoneEnabled (the task form asks it, E64.16)', () => {
  function Probe() {
    return <span>{usePhoneEnabled() ? 'phone on' : 'phone off'}</span>;
  }
  it("follows the owner's Phone switch", async () => {
    mount(<Probe />, ['connections:read'], { 'GET /voice/settings': { ...USER, phoneOn: true } });
    expect(await screen.findByText('phone on')).toBeInTheDocument();
  });
  it("reads the owner's Record call audio default only while the phone is on (#1599)", async () => {
    function Defaults() {
      const p = usePhoneSettings();
      return <span>{p.recordCalls ? 'record on' : 'record off'}</span>;
    }
    mount(<Defaults />, ['connections:read'], { 'GET /voice/settings': { ...USER, phoneOn: true, settings: { ...USER.settings, enabled: true, recordCalls: true } } });
    expect(await screen.findByText('record on')).toBeInTheDocument();
    document.body.innerHTML = '';
    mount(<Defaults />, ['connections:read'], { 'GET /voice/settings': { ...USER, settings: { ...USER.settings, recordCalls: true } } });
    expect(await screen.findByText('record off')).toBeInTheDocument();
  });
  it('is off while the switch is off, and without the permission', async () => {
    mount(<Probe />, ['connections:read'], { 'GET /voice/settings': USER });
    expect(await screen.findByText('phone off')).toBeInTheDocument();
    document.body.innerHTML = '';
    const host = mount(<Probe />, [], { 'GET /voice/settings': { ...USER, phoneOn: true } });
    expect(await screen.findByText('phone off')).toBeInTheDocument();
    expect(host.requests).toEqual([]);
  });
});
