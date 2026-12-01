import AddIcon from '@mui/icons-material/Add';
import { Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormHelperText, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { lazy, Suspense, useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react';

import { GoalMarkdown } from '../markdown/GoalMarkdown';
import { MarkdownToolbar, type ToolbarAction } from '../markdown/MarkdownToolbar';
import type { FormattedEditorHandle } from '../markdown/GoalFormattedEditor';
import { formatText } from '../markdown/textFormat';
import { paramKey, parseGoal } from './model';

/** The formatted editor is loaded only when it is opened: the task form is the one page that pays for it (#1256). */
const GoalFormattedEditor = lazy(() => import('../markdown/GoalFormattedEditor'));

/** The three ways to see the goal (#1256). */
export type GoalView = 'text' | 'formatted' | 'preview';
const VIEW_KEY = 'hexactra.goalView';
const readView = (): GoalView => {
  try {
    const v = window.localStorage.getItem(VIEW_KEY);
    return v === 'formatted' || v === 'preview' ? v : 'text';
  } catch {
    return 'text';
  }
};
const saveView = (v: GoalView) => {
  try {
    window.localStorage.setItem(VIEW_KEY, v);
  } catch {
    // Private windows and blocked storage: the view is only a convenience.
  }
};

/** A stretch of the goal as the overlay draws it. */
export type GoalPiece = { text: string; kind: 'plain' | 'token' | 'error' };

/**
 * The goal cut into what the field highlights: each `{{Name}}` placeholder a
 * token, each malformed one (from the shared parser's errors) underlined, the
 * rest plain. The pieces join back to the goal exactly.
 */
export function goalPieces(goal: string): GoalPiece[] {
  const { segments, errors } = parseGoal(goal);
  const marks: { start: number; end: number; kind: 'token' | 'error' }[] = [];
  for (const s of segments) if ('key' in s) marks.push({ start: s.start, end: s.end, kind: 'token' });
  for (const e of errors) {
    const close = goal.indexOf('}}', e.position + 2);
    const nextOpen = goal.indexOf('{{', e.position + 2);
    const end = close >= 0 && (nextOpen < 0 || close < nextOpen) ? close + 2 : e.position + 2;
    marks.push({ start: e.position, end, kind: 'error' });
  }
  marks.sort((a, b) => a.start - b.start);
  const out: GoalPiece[] = [];
  let at = 0;
  for (const m of marks) {
    if (m.start < at) continue;
    if (m.start > at) out.push({ text: goal.slice(at, m.start), kind: 'plain' });
    out.push({ text: goal.slice(m.start, m.end), kind: m.kind });
    at = m.end;
  }
  if (at < goal.length) out.push({ text: goal.slice(at), kind: 'plain' });
  return out;
}

/** Why a typed parameter name cannot be used, or null. */
export function nameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return 'Give the parameter a name';
  if (n.length > 40) return 'At most 40 characters';
  if (!/^[\p{L}\p{N} _-]+$/u.test(n)) return 'Use letters, digits, spaces, _ and -';
  if (!paramKey(n)) return 'Use at least one letter or digit';
  return null;
}

export interface GoalFieldProps {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  required?: boolean;
  disabled?: boolean;
  error?: string | null;
  /** The helper text under the field (the goal's help and counter). */
  helperText: ReactNode;
  maxLength: number;
  /** Shows the "Insert parameter" button (#556). */
  canInsert?: boolean;
}

/**
 * The task goal (#556), written in Markdown (#1256), in one of three views of the same text:
 *
 * - **Text**: one plain, labelled text area whose `{{Name}}` placeholders are drawn as tokens by an overlay behind its text, so a
 *   screen reader still reads a single field with the goal as its value; a formatting toolbar writes Markdown around the selection.
 * - **Formatted**: a rich editor over the same Markdown (lazy-loaded), where a placeholder is an atomic token.
 * - **Preview**: the goal rendered, each placeholder a chip.
 *
 * A malformed placeholder is underlined and the parser's message is the field's error. "Insert parameter" asks for a name and puts
 * `{{Name}}` at the caret (Text and Formatted). The chosen view is remembered in this browser.
 */
export function GoalField({ value, onChange, label = 'Goal', required, disabled, error, helperText, maxLength, canInsert = true }: GoalFieldProps) {
  const uid = useId();
  const input = useRef<HTMLTextAreaElement | null>(null);
  const caret = useRef<{ start: number; end: number } | null>(null);
  const pieces = useMemo(() => goalPieces(value), [value]);
  const parseError = useMemo(() => parseGoal(value).errors[0]?.message ?? null, [value]);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const problem = nameProblem(name);
  const [view, setView] = useState<GoalView>(readView);
  const [formatted, setFormatted] = useState<FormattedEditorHandle | null>(null);
  const onHandle = useCallback((h: FormattedEditorHandle) => setFormatted(h), []);

  const chooseView = (_: unknown, next: GoalView | null) => {
    if (!next) return;
    setView(next);
    saveView(next);
  };

  /** A Text view toolbar action: Markdown around the selection, then the selection back. */
  const formatSelection = (action: ToolbarAction) => {
    const el = input.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    let link: string | undefined;
    if (action === 'link') {
      const typed = window.prompt('Link address', 'https://');
      if (typed === null) return;
      if (!/^(https?:|mailto:)/i.test(typed.trim())) return;
      link = typed.trim();
    }
    const next = formatText(value, start, end, action, link);
    if (next.text.length > maxLength) return;
    onChange(next.text);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange?.(next.start, next.end);
    });
  };

  const remember = () => {
    const el = input.current;
    if (el) caret.current = { start: el.selectionStart ?? value.length, end: el.selectionEnd ?? value.length };
  };
  const insert = () => {
    if (problem) return setNameTouched(true);
    const token = `{{${name.trim()}}}`;
    if (view === 'formatted' && formatted) {
      formatted.insert(token);
      setNaming(false);
      setName('');
      setNameTouched(false);
      return;
    }
    const at = caret.current ?? { start: value.length, end: value.length };
    const next = `${value.slice(0, at.start)}${token}${value.slice(at.end)}`.slice(0, maxLength);
    onChange(next);
    setNaming(false);
    setName('');
    setNameTouched(false);
    const pos = at.start + token.length;
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange?.(pos, pos);
    });
  };

  const shownError = error ?? parseError;
  const hasMarks = pieces.some((p) => p.kind !== 'plain');
  return (
    <Box>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 1, flexWrap: 'wrap' }}>
        <Typography variant="body2" color="text.secondary" component="span">
          Markdown is supported.
        </Typography>
        <ToggleButtonGroup size="small" exclusive value={view} onChange={chooseView} aria-label="Show the goal as">
          <ToggleButton value="text" sx={{ px: 1.5, minHeight: { xs: 40, sm: 32 } }}>
            Text
          </ToggleButton>
          <ToggleButton value="formatted" sx={{ px: 1.5, minHeight: { xs: 40, sm: 32 } }}>
            Formatted
          </ToggleButton>
          <ToggleButton value="preview" sx={{ px: 1.5, minHeight: { xs: 40, sm: 32 } }}>
            Preview
          </ToggleButton>
        </ToggleButtonGroup>
      </Box>
      {view === 'formatted' && (
        <Box>
          {/* The frame and the toolbar are drawn here: the lazy editor chunk holds no MUI component. */}
          <Box
            sx={(t) => ({
              border: 1,
              borderColor: 'divider',
              borderRadius: 1,
              '&:focus-within': { borderColor: 'primary.main', boxShadow: `0 0 0 1px ${t.palette.primary.main}` },
              '& .tiptap': { minHeight: 120, maxHeight: 480, overflowY: 'auto', px: 1.75, py: 1.25, outline: 'none', typography: 'body1', overflowWrap: 'anywhere' },
              '& .tiptap > :first-of-type': { mt: 0 },
              '& .tiptap p': { my: 0.75 },
              '& .tiptap h1, & .tiptap h2, & .tiptap h3': { fontSize: '1.1rem', fontWeight: 700, mt: 1.5, mb: 0.5 },
              '& .tiptap ul, & .tiptap ol': { pl: 3, my: 0.75 },
              '& .tiptap a': { color: 'primary.main' },
              '& .tiptap code': { fontFamily: 'monospace', fontSize: '0.9em', px: 0.5, borderRadius: 0.5, bgcolor: 'action.hover' },
              '& .tiptap blockquote': { m: 0, pl: 1.5, borderLeft: 3, borderColor: 'divider', color: 'text.secondary' },
              '& .goal-param-token': { px: 0.5, borderRadius: 1, bgcolor: alpha(t.palette.primary.main, 0.14), color: 'primary.main', fontWeight: 600 },
              ...(disabled ? { opacity: 0.6 } : {}),
            })}
          >
            <MarkdownToolbar disabled={disabled || !formatted} onAction={(a) => formatted?.run(a)} active={(a) => Boolean(formatted?.isActive(a))} />
            <Suspense fallback={<CircularProgress size={20} aria-label="Loading the editor" sx={{ m: 2 }} />}>
              <GoalFormattedEditor value={value} onChange={(md) => onChange(md.slice(0, maxLength))} disabled={disabled} label={label} onHandle={onHandle} />
            </Suspense>
          </Box>
          <FormHelperText error={Boolean(shownError)} sx={{ mx: 1.75 }}>
            {shownError ? <span>{shownError}</span> : helperText}
          </FormHelperText>
        </Box>
      )}
      {view === 'preview' && (
        <Box>
          <Box role="region" aria-label={`Formatted ${label.toLowerCase()}`} sx={{ border: 1, borderColor: 'divider', borderRadius: 1, px: 1.75, py: 1.25, minHeight: 120 }}>
            {value.trim() ? (
              <GoalMarkdown params data-testid="goal-markdown-preview">
                {value}
              </GoalMarkdown>
            ) : (
              <Typography color="text.secondary">Nothing to preview yet.</Typography>
            )}
          </Box>
          <FormHelperText error={Boolean(shownError)} sx={{ mx: 1.75 }}>
            {shownError ? <span>{shownError}</span> : helperText}
          </FormHelperText>
        </Box>
      )}
      <Box sx={{ position: 'relative', display: view === 'text' ? 'block' : 'none' }}>
        <MarkdownToolbar disabled={disabled} onAction={formatSelection} />
        <TextField
          label={label}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onSelect={remember}
          onBlur={remember}
          required={required}
          fullWidth
          multiline
          minRows={4}
          disabled={disabled}
          error={Boolean(shownError)}
          helperText={shownError ? <span>{shownError}</span> : helperText}
          inputRef={input}
          slotProps={{
            htmlInput: { maxLength, 'aria-describedby': hasMarks ? `${uid}-tokens` : undefined },
            input: {
              sx: {
                position: 'relative',
                '& textarea': { position: 'relative', zIndex: 1, background: 'transparent' },
              },
              startAdornment: hasMarks ? (
                // Drawn behind the text area's own text: the same font, padding and wrapping, the text itself transparent.
                <Box
                  aria-hidden
                  data-testid="goal-overlay"
                  sx={{
                    position: 'absolute',
                    inset: 0,
                    padding: '16.5px 14px',
                    pointerEvents: 'none',
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'break-word',
                    wordBreak: 'break-word',
                    color: 'transparent',
                    typography: 'body1',
                    lineHeight: '1.4375em',
                    letterSpacing: 'inherit',
                    overflow: 'hidden',
                    zIndex: 0,
                  }}
                >
                  {pieces.map((p, i) =>
                    p.kind === 'plain' ? (
                      <span key={i}>{p.text}</span>
                    ) : p.kind === 'token' ? (
                      <Box key={i} component="mark" data-token sx={(t) => ({ color: 'transparent', bgcolor: alpha(t.palette.primary.main, 0.18), borderRadius: 1, boxShadow: `0 0 0 1px ${alpha(t.palette.primary.main, 0.4)}` })}>
                        {p.text}
                      </Box>
                    ) : (
                      <Box key={i} component="span" data-malformed sx={{ textDecoration: 'underline wavy', textDecorationColor: (t) => t.palette.error.main, textUnderlineOffset: '3px' }}>
                        {p.text}
                      </Box>
                    ),
                  )}
                </Box>
              ) : undefined,
            },
          }}
        />
        {hasMarks && (
          <Box id={`${uid}-tokens`} sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {`Parameters: ${pieces
              .filter((p) => p.kind === 'token')
              .map((p) => p.text.slice(2, -2).trim())
              .filter((n, i, all) => all.indexOf(n) === i)
              .join(', ')}`}
          </Box>
        )}
      </Box>
      {canInsert && view !== 'preview' && (
        <Button size="small" startIcon={<AddIcon />} disabled={disabled} onMouseDown={remember} onClick={() => setNaming(true)} sx={{ mt: 0.5, minHeight: { xs: 44, sm: 'auto' } }}>
          Insert parameter
        </Button>
      )}
      <Dialog open={naming} onClose={() => setNaming(false)} aria-labelledby={`${uid}-insert`} fullWidth maxWidth="xs">
        <DialogTitle id={`${uid}-insert`}>Insert a parameter</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            fullWidth
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                insert();
              }
            }}
            error={nameTouched && Boolean(problem)}
            helperText={nameTouched && problem ? problem : 'What the blank is, for example Amount or Phone Number. You fill it in each time the task runs, or give it a saved value.'}
            sx={{ mt: 1 }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setNaming(false)} sx={{ minHeight: 44 }}>
            Cancel
          </Button>
          <Button variant="contained" onClick={insert} sx={{ minHeight: 44 }}>
            Insert
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
