import { Alert, Box, Button, Chip, FormControlLabel, Link, MenuItem, Paper, Stack, Switch, TextField, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';

import { getDecisionModelAdmin, listDecisionKeys, ORG_AI_KEYS_PATH, putDecisionModelAdmin, removeDecisionKey, saveDecisionKey, testDecisionModel, TEST_CODE_LABELS, type DecisionKeyStatus, type DecisionModelAdmin, type DecisionModelTest } from '../decisionModel/api';
import { useDecisionModelStatus } from '../decisionModel/DecisionModelStatusProvider';
import { CardSkeleton, ErrorBanner, PageContainer, PageHeader, useApiAction } from '../ui';

interface Draft {
  enabled: boolean;
  backend: string;
  model: string;
  cloudflareAccountId: string;
  selfHostedBaseUrl: string;
  selfHostedPrivate: boolean;
}
const DRAFT_KEYS = ['enabled', 'backend', 'model', 'cloudflareAccountId', 'selfHostedBaseUrl', 'selfHostedPrivate'] as const;
const draftOf = (s: DecisionModelAdmin): Draft => ({ enabled: s.enabled, backend: s.backend, model: s.model, cloudflareAccountId: s.cloudflareAccountId ?? '', selfHostedBaseUrl: s.selfHostedBaseUrl ?? '', selfHostedPrivate: s.selfHostedPrivate ?? false });

/**
 * `/admin/settings/decision-model` (E62.15, #1412): the deployment's switch for the decision model (experimental, off by default), the
 * backend (OpenAI Decisions by default) and its model, whether the backend has a key (it uses the organisation's key, with a link to
 * where it is set), and Test: one synthetic question, answered with pass or fail, a code and the latency. A Jev-format backend (E62.6:
 * Cloudflare Clef, TypeSafe Jev, a self-hosted service) shows only the fields it needs: its key (set here, write-only, as a service
 * credential), Cloudflare's account id, or the service's address.
 * `GET|PUT /api/admin/decision-model` and `POST /api/admin/decision-model/test` (`system_settings:read` / `:write`).
 */
export function DecisionModelAdminPage() {
  const { api, viewer } = usePlatformHost();
  const shell = useDecisionModelStatus();
  const canWrite = viewer.hasPermission('system_settings:write');
  const action = useApiAction();
  const [stored, setStored] = useState<DecisionModelAdmin | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState(false);
  const [test, setTest] = useState<DecisionModelTest | null>(null);
  const [keysSet, setKeysSet] = useState<DecisionKeyStatus[]>([]);
  const [keyValue, setKeyValue] = useState('');
  const { setError } = action;

  const fill = (s: DecisionModelAdmin) => {
    setStored(s);
    setDraft(draftOf(s));
  };
  const loadKeys = useCallback(async () => {
    try {
      setKeysSet(await listDecisionKeys(api));
    } catch {
      setKeysSet([]);
    }
  }, [api]);
  const load = useCallback(async () => {
    try {
      fill(await getDecisionModelAdmin(api));
      await loadKeys();
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not load the settings');
    }
  }, [api, setError, loadKeys]);
  useEffect(() => {
    void load();
  }, [load]);

  const backend = stored && draft ? (stored.backends.find((b) => b.id === draft.backend) ?? null) : null;
  const dirty = Boolean(stored && draft && DRAFT_KEYS.some((k) => draft[k] !== draftOf(stored)[k]));
  // A Jev-format backend's key is a service credential set on this page; whether one is set is read from the list (never a value).
  const ownKey = backend?.keySource === 'service_credential';
  const keyStatus = ownKey ? keysSet.find((k) => k.name === backend?.keyProvider) : undefined;
  const keySet = ownKey ? Boolean(keyStatus && (keyStatus.tiers.organization?.set || keyStatus.tiers.system?.set)) : Boolean(stored?.keyPresent && stored?.backend === draft?.backend);
  // The switch cannot be turned on until a key exists; one already on can always be turned off.
  const cannotEnable = Boolean(stored && !stored.keyPresent && !stored.enabled && !ownKey);
  const edit = (patch: Partial<Draft>) => {
    setSaved(false);
    setTest(null);
    setDraft((d) => (d ? { ...d, ...patch } : d));
  };
  const save = async () => {
    if (!draft || !stored) return;
    const body: Partial<Draft> = {};
    const before = draftOf(stored);
    for (const k of DRAFT_KEYS) if (draft[k] !== before[k]) (body as Record<string, unknown>)[k] = draft[k];
    const s = await action.run('save', () => putDecisionModelAdmin(api, body), 'Could not save the settings');
    if (!s) return;
    fill(s);
    setSaved(true);
    await shell.refresh();
  };
  const runTest = async () => {
    if (!draft) return;
    setTest(null);
    const extra = backend?.settings?.includes('cloudflareAccountId') ? { cloudflareAccountId: draft.cloudflareAccountId } : backend?.settings?.includes('selfHostedBaseUrl') ? { selfHostedBaseUrl: draft.selfHostedBaseUrl, selfHostedPrivate: draft.selfHostedPrivate } : {};
    const r = await action.run('test', () => testDecisionModel(api, { backend: draft.backend, model: draft.model, ...extra }), 'Could not run the test');
    if (r) setTest(r);
  };
  // After a key change: the key list and `keyPresent`, keeping the page's unsaved choices.
  const refreshKeys = async () => {
    await loadKeys();
    try {
      setStored(await getDecisionModelAdmin(api));
    } catch {
      // The next load shows it.
    }
  };
  const saveKey = async () => {
    if (!backend || !keyValue) return;
    const ok = await action.run('key', async () => {
      await saveDecisionKey(api, backend.keyProvider, keyValue);
      return true;
    }, 'Could not save the key');
    if (ok) setKeyValue('');
    await refreshKeys();
  };
  const removeKey = async () => {
    if (!backend) return;
    await action.run('key', () => removeDecisionKey(api, backend.keyProvider), 'Could not remove the key');
    await refreshKeys();
  };

  return (
    <PageContainer width="narrow">
      <PageHeader title="Decision model for everyone" subtitle="Let a fast decision model take the agent's routine steps, as a second way to run that tasks can compare with today's agent. Experimental." back={{ to: '/admin/settings', label: 'Settings' }} />
      <ErrorBanner error={action.error} onClose={action.clearError} />
      {!draft && !action.error && <CardSkeleton />}
      {draft && stored && (
        <Stack spacing={2}>
          <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 } }}>
            <Stack spacing={2.5}>
              <Box>
                <FormControlLabel
                  control={<Switch checked={draft.enabled} disabled={!canWrite || (cannotEnable && !draft.enabled)} onChange={(e) => edit({ enabled: e.target.checked })} />}
                  label="Enable decision model (experimental)"
                  sx={{ minHeight: 44 }}
                />
                <Typography variant="body2" color="text.secondary">
                  Off by default. While it is off every run is Standard and your users see no decision model setting. When on, each user may turn it on for themselves and choose their default way of running; each task may choose too. Turning it off is a kill switch: a run in progress hands its next step back to the agent&apos;s model, and every choice is kept.
                </Typography>
              </Box>
              <TextField select size="small" label="Backend" value={draft.backend} disabled={!canWrite} onChange={(e) => {
                const b = stored.backends.find((x) => x.id === e.target.value);
                edit({ backend: e.target.value, model: b ? b.defaultModel : draft.model });
              }} helperText="The decision backends this console has.">
                {stored.backends.map((b) => (
                  <MenuItem key={b.id} value={b.id}>
                    {b.label}
                  </MenuItem>
                ))}
              </TextField>
              <TextField select size="small" label="Model" value={backend?.models.some((m) => m.id === draft.model) ? draft.model : ''} disabled={!canWrite || !backend} onChange={(e) => edit({ model: e.target.value })} helperText="A pinned version of the backend's decision model.">
                {(backend?.models ?? []).map((m) => (
                  <MenuItem key={m.id} value={m.id}>
                    {m.label}
                  </MenuItem>
                ))}
              </TextField>
              {backend?.settings?.includes('cloudflareAccountId') && (
                <TextField size="small" label="Cloudflare account id" value={draft.cloudflareAccountId} disabled={!canWrite} onChange={(e) => edit({ cloudflareAccountId: e.target.value.trim().toLowerCase() })} error={draft.cloudflareAccountId !== '' && !/^[0-9a-f]{32}$/.test(draft.cloudflareAccountId)} helperText="32 characters, from your Cloudflare dashboard. Workers AI in this account runs the model." slotProps={{ htmlInput: { 'data-testid': 'dm-cloudflare-account' } }} />
              )}
              {backend?.settings?.includes('selfHostedBaseUrl') && (
                <>
                  <TextField size="small" label="Service address" value={draft.selfHostedBaseUrl} disabled={!canWrite} onChange={(e) => edit({ selfHostedBaseUrl: e.target.value.trim() })} placeholder="https://decide.example.internal" helperText="Your Jev-format service. The console calls <address>/v1/systemone." slotProps={{ htmlInput: { 'data-testid': 'dm-self-hosted-url' } }} />
                  <FormControlLabel control={<Switch checked={draft.selfHostedPrivate} disabled={!canWrite} onChange={(e) => edit({ selfHostedPrivate: e.target.checked })} />} label="This service is on my private network (allows http and a private address for this host only)" sx={{ minHeight: 44 }} />
                </>
              )}
              <Box>
                <Typography variant="subtitle2" component="h2" sx={{ mb: 0.5 }}>
                  Key
                </Typography>
                {ownKey && backend ? (
                  <Stack spacing={1} data-testid="dm-key-status">
                    <Typography variant="body2">
                      {keySet ? <Chip size="small" color="success" label="Key set" sx={{ mr: 1 }} /> : <Chip size="small" label={backend.keyRequired ? 'No key yet' : 'No key (optional)'} sx={{ mr: 1 }} />}
                      {backend.keyRequired ? `${backend.label} needs its key. It is stored encrypted and never shown again.` : 'Only if your service asks for one: it is sent as a Bearer token.'}
                    </Typography>
                    {canWrite && (
                      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                        <TextField size="small" type="password" autoComplete="off" label={keySet ? 'Replace the key' : 'Key'} value={keyValue} onChange={(e) => setKeyValue(e.target.value)} sx={{ flex: 1 }} />
                        <Button variant="outlined" sx={{ minHeight: 44 }} disabled={!keyValue || action.busy !== null} onClick={() => void saveKey()}>
                          Save key
                        </Button>
                        {keySet && (
                          <Button color="error" sx={{ minHeight: 44 }} disabled={action.busy !== null} onClick={() => void removeKey()}>
                            Remove
                          </Button>
                        )}
                      </Stack>
                    )}
                  </Stack>
                ) : stored.keyPresent ? (
                  <Typography variant="body2" data-testid="dm-key-status">
                    <Chip size="small" color="success" label="Key set" sx={{ mr: 1 }} />
                    The backend uses your organization&apos;s {backend?.keyProvider === 'openai' ? 'OpenAI' : (backend?.keyProvider ?? '')} key from AI settings.
                  </Typography>
                ) : (
                  <Alert severity="warning" data-testid="dm-key-status">
                    No {backend?.keyProvider === 'openai' ? 'OpenAI' : (backend?.keyProvider ?? '')} key yet, so the decision model cannot be turned on.{' '}
                    <Link component={RouterLink} to={ORG_AI_KEYS_PATH}>
                      Add one in Organization keys
                    </Link>
                    .
                  </Alert>
                )}
              </Box>
              {saved && <Alert severity="success">Saved.</Alert>}
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                <Button variant="contained" sx={{ minHeight: 44 }} disabled={!canWrite || !dirty || action.busy !== null} onClick={() => void save()}>
                  Save
                </Button>
                <Button variant="outlined" sx={{ minHeight: 44 }} disabled={!canWrite || action.busy !== null} onClick={() => void runTest()}>
                  Test
                </Button>
              </Stack>
              {test && (
                <Alert severity={test.ok ? 'success' : 'error'} data-testid="dm-test-result">
                  {test.ok ? 'Pass' : 'Fail'} · <code>{test.code}</code> · {test.latencyMs} ms. {TEST_CODE_LABELS[test.code] ?? ''}
                </Alert>
              )}
              <Typography variant="body2" color="text.secondary">
                Test sends one made-up question, never your users&apos; data, and shows only whether it passed, a code and how long it took.
              </Typography>
            </Stack>
          </Paper>
        </Stack>
      )}
    </PageContainer>
  );
}
