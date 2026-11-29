import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import { Box, ButtonBase, Collapse, Typography } from '@mui/material';
import { useId, useState, type ReactNode } from 'react';

export interface RunDetailsProps {
  /** Fold the facts behind a header (a phone, a tablet). False: they are shown as they are (a desktop). */
  folded: boolean;
  /** What is inside, in words ("policy", "inputs", "2 memories"): the header says it, so nothing is hidden without a sign. */
  contents: readonly string[];
  children: ReactNode;
}

/**
 * The secondary facts of a run on its page (E55.6, #1119): the policy and
 * model, its inputs, the memories and skills it used, the saved logins and
 * details it used, its trace id. On a small screen they sit behind one
 * "Details" header, closed until it is pressed, so the status, the result and
 * the browser come first. What a person must not miss (an error, a card
 * payment and its amount warning) is never put in here.
 *
 * With nothing to show there is no header. The facts stay mounted while
 * closed, so opening is instant and their own loading has already happened.
 */
export function RunDetails({ folded, contents, children }: RunDetailsProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!folded || contents.length === 0) return <>{children}</>;
  return (
    <Box component="section" aria-label="Details" sx={{ mb: 1.5, border: 1, borderColor: 'divider', borderRadius: 2, overflow: 'hidden' }}>
      <ButtonBase
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={id}
        sx={{ width: '100%', minHeight: 48, px: 1.5, py: 0.75, display: 'flex', alignItems: 'center', gap: 1, textAlign: 'left', justifyContent: 'flex-start' }}
      >
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="subtitle2" component="span" sx={{ display: 'block' }}>
            Details
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
            {contents.join(' · ')}
          </Typography>
        </Box>
        <ExpandMoreIcon aria-hidden sx={{ flex: 'none', transition: 'transform 150ms', transform: open ? 'rotate(180deg)' : 'none' }} />
      </ButtonBase>
      <Collapse in={open} id={id}>
        <Box sx={{ px: 1.5, pt: 0.5, pb: 1 }}>{children}</Box>
      </Collapse>
    </Box>
  );
}

/** "2 memories", "1 skill": a count with its noun. */
export const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
