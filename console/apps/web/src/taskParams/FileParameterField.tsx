import { Box, Button, FormHelperText, Stack, Typography } from '@mui/material';
import { useEffect, useId, useRef } from 'react';

import { FilePickerButton } from '../files/FileUploads';
import { GivenFilesList, useGivenFiles } from '../files/givenFiles';
import { FILES_OFF_TEXT } from '../files/model';
import { formatBytes } from '../ui';
import type { FieldDef } from './ParameterField';

export interface FileParameterFieldProps {
  def: FieldDef;
  /** The stored file's id, or '' with none. */
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  disabled?: boolean;
}

/**
 * A task's `file` parameter (E57.6, #1140): "Choose a file" uploads one file to agent storage and the field's value becomes its id. The
 * label is above the control and the error is the helper text, as for every parameter field. The file stays in the owner's storage for
 * a day, like any file they add; removing it here only clears the field.
 */
export function FileParameterField({ def, value, onChange, error, disabled }: FileParameterFieldProps) {
  const id = useId();
  const given = useGivenFiles({ max: 1 });
  const stored = given.files[0] ?? null;
  // The field's value follows the stored file: set once it is stored, cleared when it is removed.
  const sent = useRef(value);
  useEffect(() => {
    const next = stored?.id ?? '';
    if (next === sent.current) return;
    sent.current = next;
    onChange(next);
  }, [stored, onChange]);

  const helper = error ?? def.help ?? (def.required === false ? 'Optional' : 'The agent is given this file. It is deleted from your files after a day.');
  const remove = () => {
    given.clear();
  };
  return (
    <Box role="group" aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} data-param={def.key}>
      <Typography id={`${id}-label`} variant="body2" color={error ? 'error' : 'text.secondary'} sx={{ mb: 0.5 }}>
        {def.label}
        {def.required !== false ? ' *' : ''}
      </Typography>
      {stored ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', minWidth: 0 }} data-testid="file-param-chosen">
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="body2" sx={{ fontWeight: 500, overflowWrap: 'anywhere' }}>
              {stored.name}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {formatBytes(stored.size)}
            </Typography>
          </Box>
          <Button size="small" onClick={remove} disabled={disabled} aria-label={`Remove ${stored.name}`} sx={{ flexShrink: 0, minHeight: { xs: 44, sm: 'auto' } }}>
            Remove
          </Button>
        </Stack>
      ) : (
        <>
          {given.available ? (
            <FilePickerButton onFiles={given.add} multiple={false} variant="outlined" disabled={disabled || given.busy} aria-label={`${def.label}: choose a file`}>
              Choose a file
            </FilePickerButton>
          ) : (
            <Typography variant="body2" color="text.secondary">
              {FILES_OFF_TEXT}
            </Typography>
          )}
          <Box sx={{ mt: given.upload.items.length ? 1 : 0 }}>
            <GivenFilesList given={given} title={`${def.label}: upload`} />
          </Box>
        </>
      )}
      <FormHelperText id={`${id}-help`} error={Boolean(error)} sx={{ overflowWrap: 'anywhere' }}>
        {helper}
      </FormHelperText>
    </Box>
  );
}
