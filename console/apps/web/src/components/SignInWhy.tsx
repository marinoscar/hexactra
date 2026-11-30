// "Why you're asked" on a sign-in card (E58.15, #1238): the server's own line about why no saved login was used (never the model's words),
// shown above the model's text, with the fix when there is one the owner can make.
import { Link, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';

import type { SignInFix, AskedQuestion } from './questions';

/** A fix link: a console page in the app, the owner's Vault in a new tab. */
export function SignInFixLink({ fix }: { fix: SignInFix }) {
  return fix.href.startsWith('/') ? (
    <Link component={RouterLink} to={fix.href}>
      {fix.label}
    </Link>
  ) : (
    <Link href={fix.href} target="_blank" rel="noopener noreferrer">
      {fix.label}
    </Link>
  );
}

export function SignInWhy({ question }: { question: Pick<AskedQuestion, 'input' | 'signIn'> }) {
  const why = question.input === 'credentials' ? (question.signIn?.why ?? null) : null;
  if (!why) return null;
  return (
    <Typography variant="body2" sx={{ mb: 0.75, overflowWrap: 'anywhere' }} data-testid="sign-in-why" data-code={why.code}>
      <strong>Why you're asked:</strong> {why.text}
      {why.fix && (
        <>
          {' '}
          <SignInFixLink fix={why.fix} />
        </>
      )}
    </Typography>
  );
}
