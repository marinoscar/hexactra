// The health of one target from its last diagnostic report (E50.14, #984): "Working · checked 2 h ago", "Problem · checked 5 min ago",
// "Not checked yet". A colour, an icon and words, so colour is never the only signal. A problem the shared table knows is named in
// words instead of "Problem" (E58.17): "Sign-in rejected · checked 5 min ago", "API off", "Needs your whole Drive".
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlined';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlined';
import HelpOutlineIcon from '@mui/icons-material/HelpOutlineOutlined';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import { Chip } from '@mui/material';

import { CONNECTION_PROBLEMS } from '@app/shared/connection-problems';

import { formatRelative } from '../ui';
import type { DiagnosticSummary } from './api';

export function healthWords(s: (Pick<DiagnosticSummary, 'overall' | 'at'> & Partial<Pick<DiagnosticSummary, 'problem'>>) | null, now = Date.now()): string {
  if (!s || s.overall === 'skipped') return 'Not checked yet';
  const when = `checked ${formatRelative(s.at, now)}`;
  const named = s.problem && Object.prototype.hasOwnProperty.call(CONNECTION_PROBLEMS, s.problem.code) ? CONNECTION_PROBLEMS[s.problem.code]!.chip : null;
  if (named && (s.overall === 'fail' || s.overall === 'warn')) return `${named} · ${when}`;
  return s.overall === 'pass' ? `Working · ${when}` : s.overall === 'warn' ? `Warning · ${when}` : `Problem · ${when}`;
}

export function HealthChip({ summary }: { summary: DiagnosticSummary | null }) {
  const o = summary?.overall ?? 'skipped';
  const Icon = o === 'pass' ? CheckCircleOutlineIcon : o === 'warn' ? WarningAmberIcon : o === 'fail' ? ErrorOutlineIcon : HelpOutlineIcon;
  return (
    <Chip
      size="small"
      variant="outlined"
      color={o === 'pass' ? 'success' : o === 'warn' ? 'warning' : o === 'fail' ? 'error' : 'default'}
      icon={<Icon aria-hidden />}
      label={healthWords(summary)}
      data-testid="health-chip"
      data-health={o}
      sx={{ maxWidth: '100%' }}
    />
  );
}
