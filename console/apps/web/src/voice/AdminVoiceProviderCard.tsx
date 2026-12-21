// One voice provider on the administrator's Voice page (E64.15, #1518): what it calls, its cost estimate (an estimate, never a
// price), the non-secret settings it declares (rendered from the API's list, so a new provider needs no web change), its key
// (write-only) and Test.
import FactCheckOutlinedIcon from '@mui/icons-material/FactCheckOutlined';
import { Button, Paper, Stack, TextField, Typography } from '@mui/material';
import { useEffect, useState } from 'react';

import type { ServiceCredential } from '../webSearch/api';
import { KeyField } from '../webSearch/KeyField';
import { keptWords } from '../webSearch/webSearchWords';
import type { VoiceProviderView } from './api';

export interface AdminVoiceProviderCardProps {
  provider: VoiceProviderView;
  credential: ServiceCredential | undefined;
  canWrite: boolean;
  busy: string | null;
  onSave: (values: Record<string, string | number | null>) => Promise<void>;
  onTest: () => void;
  onSaveKey: (v: string) => Promise<boolean>;
  onRemoveKey: () => Promise<void>;
  /** The SIP password's stored state, and its save and remove (#1608); only for a provider with `sipPassword`. */
  sipCredential?: ServiceCredential | undefined;
  onSaveSipPassword?: (v: string) => Promise<boolean>;
  onRemoveSipPassword?: () => Promise<void>;
}

const costText = (v: string): number | null | 'bad' => (v.trim() === '' ? null : /^\d+(\.\d+)?$/.test(v.trim()) && Number(v) <= 10 ? Number(v) : 'bad');
const usd = (n: number | null) => (n === null ? 'no estimate' : `about $${n} a minute`);

/** The value matches the field's declared pattern (the server checks again). */
function fieldOk(pattern: string, maxLength: number, v: string): boolean {
  const t = v.trim();
  if (t === '') return true;
  try {
    return t.length <= maxLength && new RegExp(`^(?:${pattern.replace(/^\^/, '').replace(/\$$/, '')})$`).test(t);
  } catch {
    return true;
  }
}

export function AdminVoiceProviderCard({ provider: p, credential, canWrite, busy, onSave, onTest, onSaveKey, onRemoveKey, sipCredential, onSaveSipPassword, onRemoveSipPassword }: AdminVoiceProviderCardProps) {
  const initial = () => ({ cost: p.costPerMinuteUsd === null ? '' : String(p.costPerMinuteUsd), ...Object.fromEntries(p.fields.map((f) => [f.name, f.value ?? ''])) });
  const [values, setValues] = useState<Record<string, string>>(initial);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- refill when the saved provider changes
  useEffect(() => setValues(initial()), [p]);
  const cost = costText(values.cost ?? '');
  const bad = cost === 'bad' || p.fields.some((f) => !fieldOk(f.pattern, f.maxLength, values[f.name] ?? ''));
  const save = () => {
    if (bad) return;
    const out: Record<string, string | number | null> = { costPerMinuteUsd: cost as number | null };
    for (const f of p.fields) out[f.name] = (values[f.name] ?? '').trim() || null;
    void onSave(out);
  };
  return (
    <Paper variant="outlined" component="section" aria-label={p.label} sx={{ p: { xs: 2, sm: 3 } }}>
      <Stack spacing={1.5}>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: { sm: 'center' }, justifyContent: 'space-between' }}>
          <Typography variant="subtitle1" component="h3" sx={{ overflowWrap: 'anywhere' }}>
            {p.label}
          </Typography>
          {canWrite && (
            <Button variant="outlined" size="small" startIcon={<FactCheckOutlinedIcon />} onClick={onTest} aria-label={`Test ${p.label}`} sx={{ minHeight: 44, alignSelf: { xs: 'flex-start', sm: 'auto' } }}>
              Test
            </Button>
          )}
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
          Calls {p.hosts.join(', ')}.{' '}
          {p.costPerMinuteUsd === null && p.defaultEstimatedCostPerMinuteUsd === null
            ? 'Cost: no built-in estimate; enter your price per minute below.'
            : `Cost: ${usd(p.costPerMinuteUsd ?? p.defaultEstimatedCostPerMinuteUsd)}${p.costPerMinuteUsd !== null ? ', your figure' : ', an estimate'}.`}{' '}
          Prices change: check the provider&apos;s own page.
        </Typography>
        {p.fields.map((f) => {
          const ok = fieldOk(f.pattern, f.maxLength, values[f.name] ?? '');
          return (
            <TextField
              key={f.name}
              size="small"
              label={f.required ? `${f.label} (needed)` : f.label}
              value={values[f.name] ?? ''}
              disabled={!canWrite}
              error={!ok}
              placeholder={f.placeholder ?? undefined}
              helperText={ok ? f.help : `Not in the expected form. ${f.help}`}
              onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
              slotProps={{ htmlInput: { maxLength: f.maxLength } }}
            />
          );
        })}
        <TextField
          size="small"
          label="Estimated cost per minute (USD)"
          value={values.cost ?? ''}
          disabled={!canWrite}
          error={cost === 'bad'}
          helperText={cost === 'bad' ? 'A number from 0 to 10, such as 0.01' : `Empty: the built-in estimate (${p.defaultEstimatedCostPerMinuteUsd ?? 'none'})`}
          onChange={(e) => setValues((v) => ({ ...v, cost: e.target.value }))}
          slotProps={{ htmlInput: { inputMode: 'decimal' } }}
        />
        {canWrite && (
          <Stack direction="row">
            <Button variant="outlined" sx={{ minHeight: 44 }} disabled={bad || busy !== null} onClick={save}>
              Save {p.label} settings
            </Button>
          </Stack>
        )}
        {p.credential === 'ai_service' && (
          <Typography variant="body2" color="text.secondary">
            Uses the {p.label} key of the AI settings (the user&apos;s own, the organization&apos;s or the deployment&apos;s). The key below is
            used only when those have none.
          </Typography>
        )}
        {p.keyRef && (
          <KeyField
            label={p.keyLabel ?? (p.credential === 'ai_service' ? `${p.label} voice key (optional)` : `The deployment's ${p.label} ${p.credential === 'sip_login' ? 'SIP password' : 'API key'}`)}
            help={p.keyHelp ?? undefined}
            hasKey={credential?.tiers.system.set === true}
            setAt={credential?.tiers.system.setAt ?? null}
            kept={keptWords(credential?.binding)}
            busy={busy === `key:${p.kind}:${p.id}`}
            disabled={!canWrite}
            onSave={onSaveKey}
            onRemove={onRemoveKey}
          />
        )}
        {p.sipPassword && onSaveSipPassword && onRemoveSipPassword && (
          <KeyField
            label={p.sipPassword.label}
            help={p.sipPassword.help}
            hasKey={sipCredential?.tiers.system.set === true}
            setAt={sipCredential?.tiers.system.setAt ?? null}
            kept={keptWords(sipCredential?.binding)}
            busy={busy === `sip:${p.kind}:${p.id}`}
            disabled={!canWrite}
            onSave={onSaveSipPassword}
            onRemove={onRemoveSipPassword}
          />
        )}
      </Stack>
    </Paper>
  );
}
