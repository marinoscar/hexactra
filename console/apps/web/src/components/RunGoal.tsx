import { Box, Button, Typography } from '@mui/material';

import { GoalMarkdown } from '../markdown/GoalMarkdown';
import { useId, useLayoutEffect, useRef, useState } from 'react';

/** Lines of the goal shown before "Show more". */
const LINES = 3;
/** Three lines of body2 (0.875rem at 1.43 line height), the folded height. */
const FOLDED = `${LINES * 1.43 * 0.875}rem`;

/**
 * A run's goal under its heading (E55.4, #1097): the run is named by its short
 * title, and the goal, which can be 4,000 characters of steps and rules, is
 * read here. Three lines, then "Show more" when there is more. The text is
 * what the page was given: mask it before passing it in.
 *
 * The goal is Markdown (#1256), rendered by the shared safe renderer; folded, it is cut at three lines' height with a fade.
 */
export function RunGoal({ goal }: { goal: string }) {
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  const text = useRef<HTMLDivElement | null>(null);
  const id = useId();

  // Whether three lines hide anything: measured, because it depends on the width. Kept once seen, so the button stays to close it.
  useLayoutEffect(() => {
    const el = text.current;
    if (!el || open) return;
    const measure = () => setClipped((was) => was || el.scrollHeight > el.clientHeight + 1);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [goal, open]);
  // Without layout (and for a very long goal at any width) the length decides.
  const long = clipped || goal.length > 320 || goal.split('\n').length > LINES;

  return (
    <Box component="section" aria-label="Goal" sx={{ mb: 2 }}>
      <Typography variant="overline" component="h2" color="text.secondary" sx={{ display: 'block', lineHeight: 1.6 }}>
        Goal
      </Typography>
      <Box
        ref={text}
        id={id}
        data-testid="run-goal"
        sx={{
          position: 'relative',
          ...(open
            ? {}
            : {
                maxHeight: FOLDED,
                overflow: 'hidden',
                // A fade over the last line says there is more.
                ...(long ? { maskImage: 'linear-gradient(to bottom, black 55%, transparent)', WebkitMaskImage: 'linear-gradient(to bottom, black 55%, transparent)' } : {}),
              }),
        }}
      >
        <GoalMarkdown dense>{goal}</GoalMarkdown>
      </Box>
      {long && (
        <Button size="small" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={id} sx={{ mt: 0.5, ml: -0.5, minHeight: 32 }}>
          {open ? 'Show less' : 'Show more'}
        </Button>
      )}
    </Box>
  );
}
