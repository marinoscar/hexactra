// "Set it up in Administration → …" (E63.8, #1501): a single owner is also the administrator, so an owner page that a deployment setting
// blocks links to the admin page that sets it. Text and a link only: it changes nothing and grants nothing. Shown only to a viewer who holds
// the admin page's permission; anyone else reads the page's own plain reason ("Your administrator has not …") and gets no link.
import { Link, Typography } from '@mui/material';
import type { SxProps, Theme } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';
import { usePlatformHost } from '@marinoscar/platform-web/core';

export interface AdminSetupHintProps {
  /** The exact permission the admin page's card (and its API) requires. */
  permission: string;
  /** The admin page: `/admin/settings/…`. */
  to: string;
  /** The admin card's title, as Administration shows it. */
  page: string;
  /** The verb: "Set it up" (default), "Turn it on", … */
  action?: string;
  /** Inline (inside a sentence) or its own line. */
  inline?: boolean;
  sx?: SxProps<Theme>;
}

export function AdminSetupHint({ permission, to, page, action = 'Set it up', inline = false, sx }: AdminSetupHintProps) {
  const { viewer } = usePlatformHost();
  if (!viewer.hasPermission(permission)) return null;
  return (
    <Typography variant="body2" component={inline ? 'span' : 'p'} data-testid="admin-setup-hint" sx={{ ...(inline ? {} : { mt: 0.5 }), ...sx } as SxProps<Theme>}>
      {inline ? ' ' : ''}
      {action} in{' '}
      <Link component={RouterLink} to={to} sx={{ fontWeight: 500 }}>
        Administration → {page}
      </Link>
      .
    </Typography>
  );
}
