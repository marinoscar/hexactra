// The task form's Phone calls section (E64.16, #1519): the three per-task opt-ins for the phone agent. Shown only while the owner's phone is
// switched on (`usePhoneEnabled`); hidden, the fields keep what the task holds.
import { Autocomplete, Box, Chip, FormControlLabel, FormHelperText, Switch, TextField } from '@mui/material';
import { useId, useState, type ClipboardEvent, type FocusEvent } from 'react';

import { MAX_ALLOWED_NUMBERS, PHONE_INSTRUCTIONS_MAX, addNumbers, splitNumbers } from './values';

export interface PhoneCallsFields {
  recordCalls: boolean;
  phoneInstructions: string;
  allowedNumbers: string[];
}

export interface PhoneCallsSectionProps extends PhoneCallsFields {
  onChange: (patch: Partial<PhoneCallsFields>) => void;
  disabled?: boolean;
  errors?: { allowedNumbers?: string; phoneInstructions?: string };
}

/** `+15550100199` as a person reads it: `(555) 010-0199`; anything else as it is. */
export function formatUsNumber(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}

export const ALLOWED_NUMBERS_HELP = 'Leave empty to allow any number you give in the goal, its values or your messages. United States numbers only.';

/** The numbers the task's calls may dial, as chips: a comma, a semicolon, Enter or a paste adds what was typed; a number that cannot be called stays typed with the reason. */
export function AllowedNumbersInput({ value, onChange, disabled, error }: { value: string[]; onChange: (numbers: string[]) => void; disabled?: boolean; error?: string }) {
  const [text, setText] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);
  const full = value.length >= MAX_ALLOWED_NUMBERS;
  // Adds what can be added; returns the entries refused (they stay in the field to be corrected).
  const add = (entries: string[]): string[] => {
    const { numbers, refused } = addNumbers(value, entries);
    if (numbers.length !== value.length) onChange(numbers);
    setRefusal(refused.length ? `“${refused[0]!.entry}”: ${refused[0]!.message}` : null);
    return refused.map((r) => r.entry);
  };
  const commit = () => {
    if (text.trim()) setText(add(splitNumbers(text)).join(', '));
    else setText('');
  };
  const message = error ?? refusal;
  return (
    <Autocomplete
      multiple
      freeSolo
      options={[] as string[]}
      value={value}
      inputValue={text}
      disabled={disabled}
      clearOnBlur={false}
      onChange={(_, next, reason) => {
        if (reason === 'createOption') commit();
        else onChange(next.filter((n) => value.includes(n)));
      }}
      onInputChange={(_, next, reason) => {
        if (reason === 'reset') return;
        // A comma or a semicolon ends an entry (a number keeps its spaces, brackets and dashes).
        if (/[,;]/.test(next)) {
          const parts = next.split(/[,;]+/);
          const rest = /[,;]\s*$/.test(next) ? '' : (parts.pop() ?? '');
          const refused = add(parts.map((p) => p.trim()).filter(Boolean));
          setText([...refused, rest].filter(Boolean).join(', '));
        } else setText(next);
      }}
      renderValue={(numbers, getItemProps) =>
        numbers.map((n, index) => {
          const { key, ...props } = getItemProps({ index });
          return <Chip key={key} size="small" label={formatUsNumber(n)} {...props} />;
        })
      }
      renderInput={(params) => (
        <TextField
          {...params}
          label="Allowed numbers"
          placeholder={value.length === 0 ? 'Any number I give' : undefined}
          error={Boolean(message)}
          helperText={message ?? (full ? `${ALLOWED_NUMBERS_HELP} (${MAX_ALLOWED_NUMBERS} at most.)` : ALLOWED_NUMBERS_HELP)}
          slotProps={{
            ...params.slotProps,
            htmlInput: {
              ...params.slotProps.htmlInput,
              inputMode: 'tel',
              autoComplete: 'off',
              onBlur: (e: FocusEvent<HTMLInputElement>) => {
                params.slotProps.htmlInput.onBlur?.(e);
                commit();
              },
              onPaste: (e: ClipboardEvent<HTMLInputElement>) => {
                const pasted = e.clipboardData.getData('text');
                if (!pasted) return;
                e.preventDefault();
                setText(add(splitNumbers(`${text},${pasted}`)).join(', '));
              },
            },
          }}
        />
      )}
    />
  );
}

/** The section's fields: Record call audio (off), Instructions for this task's calls (empty: my default), Allowed numbers (empty: any number I give). */
export function PhoneCallsSection({ recordCalls, phoneInstructions, allowedNumbers, onChange, disabled, errors }: PhoneCallsSectionProps) {
  const uid = useId();
  const length = phoneInstructions.trim().length;
  return (
    <>
      <Box data-field="recordCalls">
        <FormControlLabel
          control={<Switch checked={recordCalls} disabled={disabled} onChange={(e) => onChange({ recordCalls: e.target.checked })} slotProps={{ input: { 'aria-describedby': `${uid}-record-help` } }} />}
          label="Record call audio"
        />
        <FormHelperText sx={{ mt: 0 }} id={`${uid}-record-help`}>
          The other party hears that the call is recorded. In some states recording without everyone's consent is illegal. Only you can listen to it, on the run page.
        </FormHelperText>
      </Box>
      <Box data-field="phoneInstructions">
        <TextField
          label="Instructions for this task's calls"
          placeholder="Use my default instructions"
          value={phoneInstructions}
          onChange={(e) => onChange({ phoneInstructions: e.target.value })}
          disabled={disabled}
          multiline
          minRows={2}
          maxRows={8}
          fullWidth
          error={Boolean(errors?.phoneInstructions)}
          helperText={errors?.phoneInstructions ?? (length > PHONE_INSTRUCTIONS_MAX - 200 ? `${length} / ${PHONE_INSTRUCTIONS_MAX}` : 'How the phone agent speaks on these calls: tone, how it introduces itself. Leave empty to use your default. Never a password or an account number.')}
          slotProps={{ htmlInput: { maxLength: PHONE_INSTRUCTIONS_MAX + 200 } }}
        />
      </Box>
      <Box data-field="allowedNumbers">
        <AllowedNumbersInput value={allowedNumbers} onChange={(numbers) => onChange({ allowedNumbers: numbers })} disabled={disabled} error={errors?.allowedNumbers} />
      </Box>
    </>
  );
}
