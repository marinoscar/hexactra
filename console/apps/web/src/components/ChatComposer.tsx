import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import { Box, IconButton, InputBase, Paper, Stack, Tooltip } from '@mui/material';
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

import { CHAT_MESSAGE_MAX } from './chatThread';

export interface ChatComposerProps {
  value: string;
  onChange: (value: string) => void;
  /** Send what is typed. The composer does not clear itself: the page does, once the send went through. */
  onSend: () => void;
  busy?: boolean;
  placeholder?: string;
  /** On a phone Enter breaks the line (the keyboard has no Shift+Enter worth using); elsewhere Enter sends. */
  enterSends: boolean;
  /** Put the cursor in the field when the composer appears (a desktop; never a phone, where it would open the keyboard). */
  autoFocus?: boolean;
  /** The chat's "+" (#713, #1603): one button, drawn left of the field. Its menu holds attach, the policy, the machine and the settings. */
  options?: ReactNode;
  /** The files being attached (their uploads and the stored ones): the tray, drawn inside the pill above the text. */
  attachments?: ReactNode;
  /** Sending waits (a file is still uploading): Send is off and says why. */
  sendBlocked?: string | null;
}

/**
 * The message composer (#1603): one pill holding the "+", the field and Send, at every width. The field grows upward with the text
 * (up to eight lines); "+" and Send stay on its last line. Attached files sit in a tray inside the pill, above the text. Stays usable
 * while the agent works.
 */
export function ChatComposer({ value, onChange, onSend, busy = false, placeholder = 'Message', enterSends, autoFocus = false, options, attachments, sendBlocked = null }: ChatComposerProps) {
  const input = useRef<HTMLTextAreaElement | null>(null);
  const canSend = value.trim().length > 0 && !busy && !sendBlocked;

  useEffect(() => {
    if (autoFocus) input.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    // Not while an input method is composing (Enter then picks a candidate).
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    const send = enterSends ? !e.shiftKey : e.metaKey || e.ctrlKey;
    if (!send) return;
    e.preventDefault();
    if (canSend) onSend();
  };

  return (
    <Paper
      component="form"
      variant="outlined"
      aria-label="Send a message"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSend) onSend();
      }}
      // A pill: the 28 px corner stays as the field grows. The buttons sit on the last line, so the corners never cut into the text.
      sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, p: '7px', borderRadius: '28px', bgcolor: 'background.paper', backgroundImage: 'none', boxShadow: 'none', transition: 'border-color 120ms', '&:focus-within': { borderColor: 'primary.main' } }}
    >
      {attachments}
      <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-end', minWidth: 0 }}>
        {options}
        <InputBase
          inputRef={input}
          multiline
          maxRows={8}
          fullWidth
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          inputProps={{ 'aria-label': 'Message', maxLength: CHAT_MESSAGE_MAX, enterKeyHint: enterSends ? 'send' : 'enter' }}
          // 16 px on a phone: a smaller field makes iOS zoom the page on focus. 40 px tall when empty, like the buttons beside it.
          sx={{ flex: 1, minWidth: 0, minHeight: 40, px: 0.5, py: '9px', fontSize: { xs: 16, sm: 'inherit' }, lineHeight: 1.4, '& textarea': { py: 0, scrollbarWidth: 'thin', scrollbarColor: (t) => `${t.palette.divider} transparent` } }}
        />
        <Tooltip title={sendBlocked ?? 'Send'}>
          <Box component="span" sx={{ flex: 'none', display: 'inline-flex' }}>
            <IconButton
              type="submit"
              aria-label="Send"
              disabled={!canSend}
              sx={{
                width: 40,
                height: 40,
                bgcolor: 'primary.main',
                color: 'primary.contrastText',
                '&:hover': { bgcolor: 'primary.dark' },
                '&.Mui-disabled': { bgcolor: 'action.disabledBackground', color: 'action.disabled' },
                '&::before': { content: '""', position: 'absolute', inset: -2 },
              }}
            >
              <ArrowUpwardIcon />
            </IconButton>
          </Box>
        </Tooltip>
      </Stack>
    </Paper>
  );
}
