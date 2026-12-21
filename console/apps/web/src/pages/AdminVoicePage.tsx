import FactCheckOutlinedIcon from '@mui/icons-material/FactCheckOutlined';
import { Alert, Box, Button, FormControlLabel, MenuItem, Paper, Stack, Switch, TextField, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useState } from 'react';

import { DiagnosticsPanel } from '../diagnostics/DiagnosticsPanel';
import type { DiagnosticTarget } from '../diagnostics/api';
import { CardSkeleton, ErrorBanner, PageContainer, PageHeader, toast, useApiAction } from '../ui';
import { AdminVoiceProviderCard } from '../voice/AdminVoiceProviderCard';
import { getVoiceAdmin, KIND_WORDS, removeVoiceKey, saveVoiceAdmin, saveVoiceKey, type VoiceAdminView, type VoiceCombination, type VoiceKind } from '../voice/api';
import { listCredentials, type ServiceCredential } from '../webSearch/api';

// The administrator's Voice page (E64.15, #1518; epic E64 #1503): `/api/voice/admin` (the switch, the combination, each provider's
// settings and Test) and the providers' keys through `/api/service-credentials/admin` (write-only: no page ever shows a key).

const box = { p: { xs: 2, sm: 3 } } as const;
const KINDS: VoiceKind[] = ['telephony', 'voice_model', 'engine'];
const keyOf = (c: { telephony: string; voiceModel: string; engine: string }) => `${c.telephony}|${c.voiceModel}|${c.engine}`;

/** `/admin/settings/voice`: phone calls for this console, the providers they use (only combinations that work), each provider, Test. */
export function AdminVoicePage() {
  const { api, viewer } = usePlatformHost();
  const canWrite = viewer.hasPermission('system_settings:write');
  const action = useApiAction('Could not save the voice settings');
  const [s, setS] = useState<VoiceAdminView | null>(null);
  const [creds, setCreds] = useState<ServiceCredential[]>([]);
  const [choice, setChoice] = useState('');
  const [testing, setTesting] = useState<DiagnosticTarget | null>(null);
  const { setError } = action;

  const fill = (v: VoiceAdminView) => {
    setS(v);
    setChoice(v.combination && v.combinationValid ? keyOf(v.combination) : '');
  };

  const load = useCallback(async () => {
    try {
      const [v, c] = await Promise.all([getVoiceAdmin(api), listCredentials(api).catch(() => [] as ServiceCredential[])]);
      fill(v);
      setCreds(c.filter((x) => x.service === 'voice'));
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not load the settings');
    }
  }, [api, setError]);
  useEffect(() => {
    void load();
  }, [load]);

  const save = async (patch: Record<string, unknown>) => {
    const next = await action.run('save', () => saveVoiceAdmin(api, patch));
    if (next) {
      fill(next);
      toast('Saved');
    }
  };

  const labelOf = (kind: VoiceKind, id: string) => s?.providers.find((p) => p.kind === kind && p.id === id)?.label ?? id;
  const comboLabel = (c: VoiceCombination) => `${labelOf('telephony', c.telephony)} + ${labelOf('voice_model', c.voiceModel)} + ${labelOf('engine', c.engine)}`;
  const chosen = s?.combinations.find((c) => keyOf(c) === choice) ?? null;
  const noEngine = s !== null && !s.providers.some((p) => p.kind === 'engine');

  return (
    <PageContainer width="narrow">
      <PageHeader title="Voice" subtitle="Phone calls the agent places for your users: the switch, the providers calls use, their keys and settings." back={{ to: '/admin/settings', label: 'Settings' }} />
      <ErrorBanner error={action.error} onClose={action.clearError} />
      {!s && !action.error && <CardSkeleton />}
      {s && (
        <Stack spacing={2}>
          <Paper variant="outlined" sx={box}>
            <Stack spacing={1.5}>
              {s.combinations.length === 0 && (
                <Alert severity="info" data-testid="voice-no-engine">
                  {noEngine ? 'No call engine is available yet.' : 'The installed providers do not work together yet.'} Phone calls cannot be switched on until a valid set of providers exists. You can still save each provider&apos;s key and settings and test them.
                </Alert>
              )}
              <FormControlLabel
                control={<Switch checked={s.enabled} disabled={!canWrite || (!s.enabled && !s.combinationValid) || action.busy === 'save'} onChange={(e) => void save({ enabled: e.target.checked })} />}
                label="Phone calls for this console"
                sx={{ minHeight: 44 }}
              />
              <Typography variant="body2" color="text.secondary">
                {s.available ? 'On: each user sees a Phone card in Accounts and tools and switches calls on for themselves.' : 'Off: no user sees a Phone card and no run places a call.'}
              </Typography>
              <Typography variant="subtitle2" component="h2" sx={{ pt: 1 }}>
                Providers calls use
              </Typography>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: { sm: 'flex-start' } }}>
                <TextField
                  select
                  size="small"
                  label="Telephony, voice model and call engine"
                  value={choice}
                  onChange={(e) => setChoice(e.target.value)}
                  disabled={!canWrite || s.combinations.length === 0}
                  helperText={s.combinations.length === 0 ? 'None available yet' : 'Only combinations that work together are offered.'}
                  sx={{ flex: 1, minWidth: 0 }}
                >
                  {s.combinations.map((c) => (
                    <MenuItem key={keyOf(c)} value={keyOf(c)}>
                      {comboLabel(c)}
                    </MenuItem>
                  ))}
                </TextField>
                {canWrite && (
                  <Button variant="outlined" sx={{ minHeight: 40 }} disabled={!chosen || action.busy === 'save' || (s.combination !== null && keyOf(s.combination) === choice)} onClick={() => chosen && void save({ combination: { telephony: chosen.telephony, voiceModel: chosen.voiceModel, engine: chosen.engine } })}>
                    Use these
                  </Button>
                )}
              </Stack>
              {chosen && (
                <Typography variant="body2" color="text.secondary">
                  Languages: {chosen.languages.map((l) => (l === 'en' ? 'English' : 'Spanish')).join(', ')}. Transfer to the owner: {chosen.transfer ? 'yes' : 'no'}. Keypad tones: {chosen.dtmf ? 'yes' : 'no'}.
                </Typography>
              )}
              {canWrite && (
                <Box>
                  <Button variant="outlined" size="small" startIcon={<FactCheckOutlinedIcon />} sx={{ minHeight: 44 }} onClick={() => setTesting({ kind: 'voice', provider: null, scope: 'deployment', name: 'The whole voice chain' })}>
                    Test the whole chain
                  </Button>
                </Box>
              )}
            </Stack>
          </Paper>

          {KINDS.map((kind) => {
            const list = s.providers.filter((p) => p.kind === kind);
            return (
              <Stack key={kind} spacing={1.5} component="section" aria-label={KIND_WORDS[kind]}>
                <Typography variant="h6" component="h2">
                  {KIND_WORDS[kind]}
                </Typography>
                {list.length === 0 && (
                  <Typography variant="body2" color="text.secondary">
                    {kind === 'engine' ? 'No call engine is available yet.' : 'None installed yet.'}
                  </Typography>
                )}
                {list.map((p) => (
                  <AdminVoiceProviderCard
                    key={`${p.kind}:${p.id}`}
                    provider={p}
                    credential={p.keyRef ? creds.find((c) => c.name === p.keyRef!.name) : undefined}
                    canWrite={canWrite}
                    busy={action.busy}
                    onSave={(values) => save({ [p.kind]: { [p.id]: values } })}
                    onTest={() => setTesting({ kind: 'voice', provider: { kind: p.kind, id: p.id }, scope: 'deployment', name: p.label })}
                    onSaveKey={async (v) => {
                      const ok = p.keyRef ? await action.run(`key:${p.kind}:${p.id}`, async () => (await saveVoiceKey(api, p.keyRef!, v), true)) : null;
                      await load();
                      return ok === true;
                    }}
                    onRemoveKey={async () => {
                      if (p.keyRef) await action.run(`key:${p.kind}:${p.id}`, () => removeVoiceKey(api, p.keyRef!));
                      await load();
                    }}
                    {...(p.sipPassword
                      ? {
                          sipCredential: creds.find((c) => c.name === p.sipPassword!.ref.name),
                          onSaveSipPassword: async (v: string) => {
                            const ok = await action.run(`sip:${p.kind}:${p.id}`, async () => (await saveVoiceKey(api, p.sipPassword!.ref, v), true));
                            await load();
                            return ok === true;
                          },
                          onRemoveSipPassword: async () => {
                            await action.run(`sip:${p.kind}:${p.id}`, () => removeVoiceKey(api, p.sipPassword!.ref));
                            await load();
                          },
                        }
                      : {})}
                  />
                ))}
              </Stack>
            );
          })}
        </Stack>
      )}
      <DiagnosticsPanel target={testing} onClose={() => setTesting(null)} note="Read checks only, with the deployment's keys: no call is placed." actions={{ canAdmin: true, adminHref: '/admin/settings/voice' }} />
    </PageContainer>
  );
}
