// The Phone card of the Accounts and tools page (E64.15, #1518; epic E64 #1503): the owner's one switch and one text box for phone
// calls, and the few settings a call needs. Shown only when the administrator set voice up (`available`). The whole list:
// the Phone switch, the instructions for the phone agent, the number to transfer calls to, the default language, the longest call and
// hold, and what the agent does when something is outside the goal. Writes need `connections:write`.
import FactCheckOutlinedIcon from '@mui/icons-material/FactCheckOutlined';
import { Alert, Box, Button, FormControl, FormControlLabel, FormHelperText, FormLabel, MenuItem, Paper, Radio, RadioGroup, Stack, Switch, TextField, Typography } from '@mui/material';
import { mentionsAi, PHONE_INSTRUCTIONS_MAX } from '@app/shared/phone-instructions';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useState } from 'react';

import { DiagnosticsPanel } from '../diagnostics/DiagnosticsPanel';
import type { DiagnosticTarget } from '../diagnostics/api';
import { ErrorBanner, toast, useApiAction } from '../ui';
import { displayUsNumber, getVoiceSettings, looksLikeUsNumber, saveVoiceSettings, type PhoneLanguage, type VoiceUserSettings, type VoiceUserView } from './api';

const box = { p: { xs: 2, sm: 3 } } as const;
const TOUCH = { minHeight: 44 } as const;

export const PHONE_GUIDANCE = 'This is guidance. It cannot change who is called or lift the safety rules.';
export const PHONE_AI_HINT = 'Some states require an AI caller to say so.';

interface Form {
  instructions: string;
  transferNumber: string;
  language: PhoneLanguage;
  maxCallMinutes: string;
  maxHoldMinutes: string;
  onOutOfBrief: VoiceUserSettings['onOutOfBrief'];
  recordCalls: boolean;
}

const formOf = (v: VoiceUserView): Form => ({
  instructions: v.settings.instructions ?? v.defaults.instructions[v.settings.language],
  transferNumber: displayUsNumber(v.settings.transferNumber),
  language: v.settings.language,
  maxCallMinutes: String(v.settings.maxCallMinutes),
  maxHoldMinutes: String(v.settings.maxHoldMinutes),
  onOutOfBrief: v.settings.onOutOfBrief,
  recordCalls: v.settings.recordCalls ?? false,
});

const minutesOf = (v: string): number | null => (/^\d{1,3}$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 240 ? Number(v) : null);

/** The Phone section's body. The page renders it only when `view.available` (the administrator set voice up). */
export function PhoneSection({ view: initial, onChanged }: { view: VoiceUserView; onChanged?: (v: VoiceUserView) => void }) {
  const { api, viewer } = usePlatformHost();
  const canWrite = viewer.hasPermission('connections:write');
  const action = useApiAction('Could not save your phone settings');
  const [view, setView] = useState<VoiceUserView>(initial);
  const [form, setForm] = useState<Form>(() => formOf(initial));
  const [testing, setTesting] = useState<DiagnosticTarget | null>(null);

  const apply = (v: VoiceUserView) => {
    setView(v);
    setForm(formOf(v));
    onChanged?.(v);
  };

  const toggle = async (on: boolean) => {
    const v = await action.run('switch', () => saveVoiceSettings(api, { enabled: on }));
    if (v) {
      apply(v);
      toast(on ? 'Phone calls on' : 'Phone calls off');
    }
  };

  // The box follows the language while it still holds the shipped text.
  const shipped = view.defaults.instructions;
  const isShipped = (text: string) => Object.values(shipped).some((d) => d.trim() === text.trim());
  const setLanguage = (language: PhoneLanguage) => setForm((f) => ({ ...f, language, instructions: isShipped(f.instructions) ? shipped[language] : f.instructions }));

  const call = minutesOf(form.maxCallMinutes);
  const hold = minutesOf(form.maxHoldMinutes);
  const holdTooLong = call !== null && hold !== null && hold > call;
  const numberBad = form.transferNumber.trim() !== '' && !looksLikeUsNumber(form.transferNumber);
  const tooLong = form.instructions.length > PHONE_INSTRUCTIONS_MAX;
  const invalid = call === null || hold === null || holdTooLong || numberBad || tooLong;

  const save = async () => {
    if (invalid) return;
    const v = await action.run('save', () =>
      saveVoiceSettings(api, {
        instructions: form.instructions.trim() === '' || isShipped(form.instructions) ? null : form.instructions,
        transferNumber: form.transferNumber.trim() === '' ? null : form.transferNumber.trim(),
        language: form.language,
        maxCallMinutes: call,
        maxHoldMinutes: hold,
        onOutOfBrief: form.onOutOfBrief,
        recordCalls: form.recordCalls,
      }),
    );
    if (v) {
      apply(v);
      toast('Saved');
    }
  };

  return (
    <Stack spacing={2}>
      <ErrorBanner error={action.error} onClose={action.clearError} />
      <Paper variant="outlined" sx={box}>
        <Stack spacing={2}>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: { sm: 'center' }, justifyContent: 'space-between' }}>
            <FormControlLabel
              control={<Switch checked={view.settings.enabled} disabled={!canWrite || action.busy === 'switch'} onChange={(e) => void toggle(e.target.checked)} />}
              label="Let the agent place phone calls for me"
              sx={TOUCH}
            />
            {canWrite && (
              <Button variant="outlined" size="small" startIcon={<FactCheckOutlinedIcon />} onClick={() => setTesting({ kind: 'voice', provider: null, scope: 'user', name: 'Phone calls' })} sx={{ ...TOUCH, alignSelf: { xs: 'flex-start', sm: 'auto' } }}>
                Test
              </Button>
            )}
          </Stack>
          <Typography variant="body2" color="text.secondary">
            The agent calls only a number you gave it or a contact you name, in English or Spanish, and says it is an AI if asked. Stop hangs up.
          </Typography>

          <TextField
            label="Instructions for the phone agent"
            value={form.instructions}
            onChange={(e) => setForm((f) => ({ ...f, instructions: e.target.value }))}
            disabled={!canWrite}
            multiline
            minRows={4}
            fullWidth
            error={tooLong}
            helperText={`${PHONE_GUIDANCE} ${form.instructions.length}/${PHONE_INSTRUCTIONS_MAX}`}
            slotProps={{ htmlInput: { 'data-testid': 'phone-instructions' } }}
          />
          {!mentionsAi(form.instructions) && (
            <Alert severity="warning" data-testid="phone-ai-hint">
              {PHONE_AI_HINT}
            </Alert>
          )}

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
            <TextField
              label="Number to transfer calls to"
              value={form.transferNumber}
              onChange={(e) => setForm((f) => ({ ...f, transferNumber: e.target.value }))}
              disabled={!canWrite}
              error={numberBad}
              helperText={numberBad ? 'A United States number, such as (555) 010-0199' : 'Your US number, for when you join a call or the agent hands it to you.'}
              placeholder="(555) 010-0199"
              slotProps={{ htmlInput: { inputMode: 'tel', autoComplete: 'tel' } }}
              sx={{ flex: 1 }}
            />
            <TextField select label="Default language" value={form.language} onChange={(e) => setLanguage(e.target.value as PhoneLanguage)} disabled={!canWrite} sx={{ minWidth: 180 }}>
              <MenuItem value="en">English</MenuItem>
              <MenuItem value="es">Spanish</MenuItem>
            </TextField>
          </Stack>

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
            <TextField
              label="Longest call (minutes)"
              value={form.maxCallMinutes}
              onChange={(e) => setForm((f) => ({ ...f, maxCallMinutes: e.target.value }))}
              disabled={!canWrite}
              error={call === null}
              helperText={call === null ? 'From 1 to 240' : ' '}
              slotProps={{ htmlInput: { inputMode: 'numeric' } }}
            />
            <TextField
              label="Longest hold (minutes)"
              value={form.maxHoldMinutes}
              onChange={(e) => setForm((f) => ({ ...f, maxHoldMinutes: e.target.value }))}
              disabled={!canWrite}
              error={hold === null || holdTooLong}
              helperText={hold === null ? 'From 1 to 240' : holdTooLong ? 'No longer than the longest call' : ' '}
              slotProps={{ htmlInput: { inputMode: 'numeric' } }}
            />
          </Stack>

          <FormControl disabled={!canWrite}>
            <FormLabel id="phone-out-of-brief">When something is outside the goal</FormLabel>
            <RadioGroup aria-labelledby="phone-out-of-brief" value={form.onOutOfBrief} onChange={(e) => setForm((f) => ({ ...f, onOutOfBrief: e.target.value as Form['onOutOfBrief'] }))}>
              <FormControlLabel value="transfer" control={<Radio />} label="Transfer to me" sx={TOUCH} />
              <FormControlLabel value="call_back" control={<Radio />} label="Say I'll call back" sx={TOUCH} />
            </RadioGroup>
          </FormControl>

          {/* The default of every new chat and task, and of a run started from an AI app or the API (#1599). */}
          <Box>
            <FormControlLabel
              control={<Switch checked={form.recordCalls} disabled={!canWrite} onChange={(e) => setForm((f) => ({ ...f, recordCalls: e.target.checked }))} slotProps={{ input: { 'aria-describedby': 'phone-record-help' } }} />}
              label="Record call audio"
              sx={TOUCH}
            />
            <FormHelperText id="phone-record-help" sx={{ mt: 0 }}>
              The starting value for new chats and tasks, and for calls from an AI app. The agent says the call is recorded first. Only you can play a recording; some states require every party's consent.
            </FormHelperText>
          </Box>

          {canWrite && (
            <Box>
              <Button variant="contained" sx={TOUCH} disabled={invalid || action.busy === 'save'} onClick={() => void save()}>
                Save phone settings
              </Button>
            </Box>
          )}
        </Stack>
      </Paper>
      <DiagnosticsPanel target={testing} onClose={() => setTesting(null)} note="Checks the setup only: no call is placed." actions={{ canAdmin: viewer.hasPermission('system_settings:read'), adminHref: '/admin/settings/voice' }} />
    </Stack>
  );
}

/** The owner's voice settings for the page, or null when voice is not set up or they cannot be read (then no Phone card). */
export function useVoiceSettings(): { view: VoiceUserView | null; reload: () => Promise<void> } {
  const { api, viewer } = usePlatformHost();
  const canRead = viewer.hasPermission('connections:read');
  const [view, setView] = useState<VoiceUserView | null>(null);
  const reload = useCallback(async () => {
    if (!canRead) return;
    setView(await getVoiceSettings(api).catch(() => null));
  }, [api, canRead]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { view, reload };
}
