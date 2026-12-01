import VisibilityOffOutlined from '@mui/icons-material/VisibilityOffOutlined';
import VisibilityOutlined from '@mui/icons-material/VisibilityOutlined';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  FormControl,
  FormControlLabel,
  FormGroup,
  FormHelperText,
  FormLabel,
  IconButton,
  InputAdornment,
  Link,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link as RouterLink } from 'react-router-dom';

import { numberError, numberHint, selectionBounds, selectionHelp, selectionOk, textError } from '@app/shared/question-rules';

import { FormQuestion } from '../taskParams/FormQuestion';
import { MemoryProposalForm } from './MemoryProposalForm';
import { SaveLoginForm } from './SaveLoginForm';
import { SignInFixLink } from './SignInWhy';
import { digitsOnly, secretLabel, type AnswerBody, type AskedQuestion, type QuestionOption } from './questions';
import { ScanPicture } from './ScanPicture';
import { ConnectionActionCard } from './ConnectionActionCard';
import { signinHref } from './ProfileSigninWarning';
import { NO_REMEMBER, RememberRuleField, amountError, rememberRuleOf, type RememberRuleState } from './RememberRuleField';

export interface QuestionAnswerFormProps {
  question: AskedQuestion;
  /** Sends the answer. A secret is passed here once and never kept by the form. */
  onSubmit: (answer: AnswerBody) => void | Promise<void>;
  /** Opens the browser of a browser-bound question (shown when it has a viewer). */
  onOpenBrowser?: () => void;
  /** Every control is disabled (the viewer may not answer). */
  disabled?: boolean;
  /** The answer is being sent: every control is disabled and the primary button shows progress. */
  busy?: boolean;
  /**
   * Whether "Don't ask again" may be offered (#555): the signed-in web and Android app only. Defaults to true;
   * shown only for a question the server marked rememberable.
   */
  allowRemember?: boolean;
}

/** A shown secret hides again after this long without a keystroke. */
export const SECRET_AUTO_HIDE_MS = 30_000;

/** More options than this scroll inside the form, so the action row stays in reach. */
export const OPTIONS_SCROLL_ABOVE = 8;

const SECRET_HELP = "Sent straight to the agent's browser. Never stored or shown again.";
/** A sign-in card that offers "Save this login" (E58.23): the password is stored only while the box is ticked (ticked by default). */
export const SIGN_IN_SAVE_HELP = "Sent straight to the agent's browser; never shown again. Stored only while Save is ticked.";

/** The box's label (E58.23): the site and the owner's store. */
export function saveOfferLabel(site: string, provider: 'vault' | 'builtin'): string {
  return `Save this login for ${site} in ${provider === 'builtin' ? 'your saved logins' : 'your Vault'}`;
}

/** What ticking it does (E58.23: saved on entry, updated on re-entry). */
export function saveOfferHelp(): string {
  return "Saved as soon as you press Sign in, and updated if you type a new one later. The agent never sees it. Untick if you don't want it saved.";
}

/** One action button: full width and 44 px tall on a phone, its own width from `sm` up. */
const ACTION_SX = { width: { xs: '100%', sm: 'auto' }, minHeight: { xs: 44, sm: 'auto' } } as const;

/** An option row: full width, at least 44 px tall, the whole row clickable, its text wrapping. */
const OPTION_ROW_SX = {
  m: 0,
  width: '100%',
  minHeight: 44,
  alignItems: 'flex-start',
  borderRadius: 1,
  '&:hover': { bgcolor: 'action.hover' },
  '& .MuiFormControlLabel-label': { flex: 1, minWidth: 0, overflowWrap: 'anywhere', pt: '5px' },
} as const;

// The answer rules (constraints, selections) are shared with the MCP Apps
// question card and the API: packages/shared/question-rules.js.
export { numberError, textError } from '@app/shared/question-rules';

function OptionLabel({ o }: { o: QuestionOption }) {
  return (
    <Box sx={{ py: 0.5, overflowWrap: 'anywhere' }}>
      <Typography component="span" sx={{ overflowWrap: 'anywhere' }}>
        {o.label}
      </Typography>
      {o.description && (
        <Typography component="span" variant="body2" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
          {o.description}
        </Typography>
      )}
    </Box>
  );
}

/** The options of a choice: a plain list, or a scrolling box when there are many. */
function OptionsBox({ count, children }: { count: number; children: ReactNode }) {
  if (count <= OPTIONS_SCROLL_ABOVE) return <>{children}</>;
  return (
    <Box data-testid="options-scroll" sx={{ maxHeight: '50vh', overflowY: 'auto', border: 1, borderColor: 'divider', borderRadius: 1, mt: 0.5 }}>
      {children}
    </Box>
  );
}

/**
 * The answer form of one question, for every input type: a radio group, a
 * set of checkboxes, a text or number field, Approve/Deny (with a second
 * step for a high-risk confirmation), a secret field with a show/hide
 * control, or Done (after taking over the browser). Decline is always
 * offered, last. The actions are one row from `sm` up and a full-width
 * stack on a phone; every label is forced above its field, so no text is
 * ever drawn over a value.
 *
 * A secret lives in this component's state only while it is typed: it is
 * dropped before `onSubmit` is called, and showing it only changes the
 * input's `type`.
 */
export function QuestionAnswerForm(props: QuestionAnswerFormProps) {
  // A task run's missing values (#552, #556): its own form of typed fields, one Send.
  if (props.question.input === 'form') return <FormQuestion fields={props.question.fields ?? []} onSubmit={props.onSubmit} disabled={props.disabled} busy={props.busy} />;
  // A memory the agent proposes (#553): its own card, Save or Not now.
  if (props.question.input === 'memory') {
    return props.question.proposal ? <MemoryProposalForm proposal={props.question.proposal} onSubmit={props.onSubmit} disabled={props.disabled} busy={props.busy} /> : null;
  }
  // "Save this login?" (E37.4b): its own card, Save, Not now or Never for this site.
  if (props.question.input === 'save_login') {
    return props.question.saveLogin ? <SaveLoginForm card={props.question.saveLogin} onSubmit={props.onSubmit} disabled={props.disabled} busy={props.busy} /> : null;
  }
  return <TypedAnswerForm {...props} />;
}

function TypedAnswerForm({ question: q, onSubmit, onOpenBrowser, disabled: off, busy = false, allowRemember = true }: QuestionAnswerFormProps) {
  const disabled = Boolean(off) || busy;
  const [value, setValue] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [secret, setSecret] = useState('');
  // A one-time code starts shown (typing it blind causes retries); anything else starts hidden.
  const shownByDefault = q.kind === 'code';
  const [shown, setShown] = useState(shownByDefault);
  const [confirming, setConfirming] = useState(false);
  const [opened, setOpened] = useState(false);
  // The site's "remember me" option (#527): ticked by default, the person unticks it.
  const [remember, setRemember] = useState(true);
  // "Save this sign-in" (E37.16): ticked by default (owner's decision, E58.19 #1251), so a sign-in that works is saved; the owner unticks
  // it to not save. The tick sent with the answer is still the owner's own answer on the card. Only on a sign-in card the server offered it on.
  const saveOffer = q.input === 'credentials' ? (q.saveOffer ?? null) : null;
  const [saveSignIn, setSaveSignIn] = useState(true);
  // E58.15: a login saved for another address of this site; ticked, the sign-in is not typed: the login is allowed here (the owner's act).
  const nearMatch = q.input === 'credentials' ? (q.signIn?.nearMatch ?? null) : null;
  const saveUnavailable = q.input === 'credentials' && !saveOffer ? (q.signIn?.saveUnavailable ?? null) : null;
  const [useNear, setUseNear] = useState(false);
  // "Don't ask again" (#555): off by default; only on an approval the server marked rememberable.
  const [rule, setRule] = useState<RememberRuleState>(NO_REMEMBER);
  const rememberable = allowRemember && q.kind === 'confirmation' && (q.input === 'confirm' || q.input === 'none') ? (q.rememberable ?? null) : null;
  const ruleBody = rememberRuleOf(rememberable, rule);
  const ruleAnswer = ruleBody ? { rememberRule: ruleBody } : {};
  // A ticked box with an amount that is not one: the approval waits until it is fixed (never sent without the rule).
  const ruleBlocked = Boolean(rememberable && rule.ticked && amountError(rule.amount, rememberable.requiresLimit === true));
  const ruleField = rememberable ? <RememberRuleField rememberable={rememberable} value={rule} onChange={setRule} disabled={disabled} /> : null;
  const isSecret = q.input === 'secret' || q.input === 'credentials';
  const rememberAnswer = q.rememberLabel ? { remember } : {};
  const options = q.options ?? [];
  const c = q.constraints;
  const bounds = selectionBounds(c, options.length);
  const minSel = bounds.min;
  const maxSel = bounds.max;
  const confirmLabel = q.confirmLabel ?? 'Approve';
  const denyLabel = q.denyLabel ?? 'Deny';

  const error = useMemo(() => (q.input === 'number' ? numberError(value, c) : q.input === 'text' ? textError(value, c) : null), [q.input, value, c]);

  // A shown secret hides again when the tab is hidden...
  useEffect(() => {
    if (!isSecret) return;
    const hide = () => {
      if (document.visibilityState === 'hidden') setShown(false);
    };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, [isSecret]);
  // ...and after 30 s without a keystroke (`secret` restarts the timer).
  useEffect(() => {
    if (!isSecret || !shown) return;
    const t = setTimeout(() => setShown(false), SECRET_AUTO_HIDE_MS);
    return () => clearTimeout(t);
  }, [isSecret, shown, secret]);

  const send = (answer: AnswerBody) => {
    setConfirming(false);
    void onSubmit(answer);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (disabled) return;
    switch (q.input) {
      case 'text':
      case 'number':
        if (value.trim() !== '' && !error) send({ outcome: 'completed', value: q.input === 'number' ? value.trim() : value });
        return;
      case 'choice':
        if (value) send({ outcome: 'completed', value });
        return;
      case 'multi_choice':
        if (selectionOk(picked.length, bounds)) send({ outcome: 'completed', values: options.map((o) => o.id).filter((id) => picked.includes(id)) });
        return;
      case 'secret': {
        if (!secret) return;
        // Dropped from the form (and hidden again) before it is sent: the secret is not kept in state.
        const v = secret;
        setSecret('');
        setShown(false);
        send({ outcome: 'completed', value: v, ...rememberAnswer });
        return;
      }
      case 'credentials': {
        if (nearMatch && useNear) {
          send({ outcome: 'completed', useNearMatch: true });
          return;
        }
        if (!value.trim() || !secret) return;
        // The password leaves the form's state before it is sent, as a secret does.
        const v = secret;
        setSecret('');
        setShown(false);
        // E58.24: the server saves by default; an untick is sent as `saveLogin: false`, the only thing that stops it.
        send({ outcome: 'completed', value: value.trim(), secret: v, ...rememberAnswer, ...(saveOffer ? { saveLogin: saveSignIn } : {}) });
        return;
      }
      default:
        if (ruleBlocked) return;
        send({ outcome: 'completed', ...ruleAnswer });
    }
  };

  const decline = (
    <Button color="error" variant="text" disabled={disabled} onClick={() => send({ outcome: 'cancelled' })} sx={ACTION_SX}>
      Decline
    </Button>
  );
  const canOpen = Boolean(q.viewerUrl && onOpenBrowser);
  const open = () => {
    setOpened(true);
    onOpenBrowser?.();
  };
  // Primary first, then the secondary actions, then Open the browser, then Decline: one row from `sm` up, a full-width stack on a phone.
  const actions = (primary: ReactNode, openBrowser: ReactNode = canOpen && (
    <Button onClick={open} disabled={disabled} sx={ACTION_SX}>
      Open the browser
    </Button>
  )) => (
    <Stack data-testid="question-actions" direction={{ xs: 'column', sm: 'row' }} spacing={1} useFlexGap sx={{ flexWrap: { sm: 'wrap' }, alignItems: { xs: 'stretch', sm: 'center' }, mt: 2 }}>
      {primary}
      {openBrowser}
      {decline}
    </Stack>
  );

  if (q.input === 'confirm') {
    const high = q.risk !== 'low';
    if (confirming) {
      return (
        <Box sx={{ mt: 2 }}>
          {q.action && <ConnectionActionCard action={q.action} />}
          <Alert severity="warning" role="alert" sx={{ overflowWrap: 'anywhere', mt: q.action ? 1.5 : 0 }}>
            This is a high-risk action. Are you sure you want to {confirmLabel.toLowerCase()}?
          </Alert>
          <Stack data-testid="question-actions" direction={{ xs: 'column', sm: 'row' }} spacing={1} useFlexGap sx={{ flexWrap: { sm: 'wrap' }, mt: 2 }}>
            <Button variant="contained" color="warning" disabled={disabled || ruleBlocked} loading={busy} onClick={() => send({ outcome: 'completed', value: 'approve', ...ruleAnswer })} sx={ACTION_SX}>
              Yes, {confirmLabel}
            </Button>
            <Button disabled={disabled} onClick={() => setConfirming(false)} sx={ACTION_SX}>
              Back
            </Button>
          </Stack>
        </Box>
      );
    }
    return (
      <>
        {q.action && <ConnectionActionCard action={q.action} />}
        {actions(
          <>
            <Button variant="contained" disabled={disabled || ruleBlocked} loading={busy} onClick={() => (high ? setConfirming(true) : send({ outcome: 'completed', value: 'approve', ...ruleAnswer }))} sx={ACTION_SX}>
              {confirmLabel}
            </Button>
            <Button variant="outlined" disabled={disabled} onClick={() => send({ outcome: 'completed', value: 'deny' })} sx={ACTION_SX}>
              {denyLabel}
            </Button>
          </>,
        )}
        {ruleField}
      </>
    );
  }

  /**
   * A masked field. `code`: a one-time code (shown by default, the phone's
   * code autofill); `hidden`: a password the browser must not save or fill;
   * `sign-in`: a site's password, which the phone's password manager may fill
   * (#527).
   */
  const secretField = (label: string, mode: 'code' | 'hidden' | 'sign-in') => (
    <TextField
      fullWidth
      label={label}
      type={shown ? 'text' : 'password'}
      value={secret}
      onChange={(e) => setSecret(e.target.value)}
      disabled={disabled}
      helperText={saveOffer ? SIGN_IN_SAVE_HELP : SECRET_HELP}
      slotProps={{
        // Always above the field: an autofilled or pasted value can never sit under the label.
        inputLabel: { shrink: true },
        htmlInput: {
          // `new-password` is the value Chrome honours to stop autofill and save prompts; a code is a one-time code; a sign-in lets the password manager fill it.
          autoComplete: mode === 'code' ? 'one-time-code' : mode === 'sign-in' ? 'current-password' : 'new-password',
          inputMode: mode === 'code' && digitsOnly(c?.pattern) ? 'numeric' : 'text',
          spellCheck: false,
          autoCapitalize: 'none',
          autoCorrect: 'off',
          // Password managers: do not offer to save or fill a code or a one-off password.
          ...(mode === 'sign-in' ? {} : { 'data-1p-ignore': 'true', 'data-lpignore': 'true' }),
        },
        input: {
          endAdornment: (
            <InputAdornment position="end">
              <IconButton
                aria-label={shown ? 'Hide value' : 'Show value'}
                aria-pressed={shown}
                edge="end"
                disabled={disabled}
                onClick={() => setShown((v) => !v)}
                // The field keeps its focus and caret.
                onMouseDown={(e) => e.preventDefault()}
              >
                {shown ? <VisibilityOffOutlined /> : <VisibilityOutlined />}
              </IconButton>
            </InputAdornment>
          ),
        },
      }}
    />
  );
  // The site's own words, as plain text (#527).
  const rememberField = q.rememberLabel ? (
    <FormControlLabel
      sx={{ mt: q.input === 'secret' ? 1 : 0, alignItems: 'flex-start', '& .MuiCheckbox-root': { pt: 0.5 } }}
      control={<Checkbox checked={remember} onChange={(e) => setRemember(e.target.checked)} disabled={disabled} />}
      label={<Typography variant="body2" sx={{ pt: 0.75, overflowWrap: 'anywhere' }}>{q.rememberLabel}</Typography>}
    />
  ) : null;

  let field: ReactNode = null;
  let ready = true;
  let primaryLabel = 'Send';
  switch (q.input) {
    case 'choice':
      ready = Boolean(value);
      field = (
        <FormControl fullWidth>
          <FormLabel id="question-choice">Choose one</FormLabel>
          <OptionsBox count={options.length}>
            <RadioGroup aria-labelledby="question-choice" value={value} onChange={(e) => setValue(e.target.value)}>
              {options.map((o) => (
                <FormControlLabel key={o.id} value={o.id} control={<Radio />} label={<OptionLabel o={o} />} disabled={disabled} sx={OPTION_ROW_SX} />
              ))}
            </RadioGroup>
          </OptionsBox>
        </FormControl>
      );
      break;
    case 'multi_choice': {
      ready = selectionOk(picked.length, bounds);
      const help = selectionHelp(bounds, options.length);
      field = (
        <FormControl fullWidth component="fieldset">
          <FormLabel component="legend">{help}</FormLabel>
          <OptionsBox count={options.length}>
            <FormGroup>
              {options.map((o) => {
                const on = picked.includes(o.id);
                return (
                  <FormControlLabel
                    key={o.id}
                    control={<Checkbox checked={on} onChange={() => setPicked((p) => (on ? p.filter((x) => x !== o.id) : [...p, o.id]))} />}
                    label={<OptionLabel o={o} />}
                    disabled={disabled || (!on && picked.length >= maxSel)}
                    sx={OPTION_ROW_SX}
                  />
                );
              })}
            </FormGroup>
          </OptionsBox>
          <FormHelperText sx={{ mx: 0 }}>
            {picked.length} of {maxSel} selected{picked.length < minSel && minSel > 1 ? ` (at least ${minSel})` : ''}
          </FormHelperText>
        </FormControl>
      );
      break;
    }
    case 'text': {
      ready = value.trim() !== '' && !error;
      const counter = c?.maxLength ? `${value.length} / ${c.maxLength}` : null;
      // A sign-in's username (#524): the phone's password manager may offer it, and nothing "corrects" it.
      const login = q.kind === 'login';
      field = (
        <TextField
          fullWidth
          label={login ? 'Username or email' : 'Your answer'}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={disabled}
          multiline={Boolean(c?.multiline)}
          minRows={c?.multiline ? 3 : undefined}
          error={Boolean(error)}
          // The error on the left, the counter on the right; nothing (no placeholder line) when there is neither.
          helperText={
            error || counter ? (
              <Box component="span" sx={{ display: 'flex', justifyContent: 'space-between', gap: 1 }}>
                <span>{error}</span>
                {counter && (
                  <Box component="span" sx={{ flexShrink: 0, color: 'text.secondary' }}>
                    {counter}
                  </Box>
                )}
              </Box>
            ) : undefined
          }
          slotProps={{ inputLabel: { shrink: true }, htmlInput: { maxLength: c?.maxLength, ...(login ? { autoComplete: 'username', autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false } : { autoComplete: 'off' }) } }}
        />
      );
      break;
    }
    case 'number':
      ready = value.trim() !== '' && !error;
      field = (
        <TextField
          fullWidth
          label="Number"
          type="number"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={disabled}
          error={Boolean(error)}
          helperText={error ?? (numberHint(c) || undefined)}
          // No native spinner: on a phone it takes the room the value and the unit need.
          sx={{
            '& input[type=number]': { MozAppearance: 'textfield', minWidth: 0 },
            '& input::-webkit-outer-spin-button, & input::-webkit-inner-spin-button': { WebkitAppearance: 'none', margin: 0 },
          }}
          slotProps={{
            inputLabel: { shrink: true },
            htmlInput: { min: c?.min, max: c?.max, step: c?.step ?? 'any', inputMode: 'decimal' },
            input: c?.unit ? { endAdornment: <InputAdornment position="end" sx={{ flexShrink: 0, maxWidth: '50%', overflow: 'hidden' }}>{c.unit}</InputAdornment> } : undefined,
          }}
        />
      );
      break;
    case 'secret':
      ready = Boolean(secret);
      field = (
        <>
          {secretField(secretLabel(q.kind), q.kind === 'code' ? 'code' : 'hidden')}
          {rememberField}
        </>
      );
      break;
    case 'credentials':
      ready = (nearMatch !== null && useNear) || (value.trim() !== '' && Boolean(secret));
      primaryLabel = nearMatch && useNear ? 'Use it here' : 'Sign in';
      field = (
        <Stack spacing={2}>
          {nearMatch && (
            <Box data-testid="sign-in-near-match">
              <FormControlLabel
                sx={{ m: 0, alignItems: 'flex-start', '& .MuiCheckbox-root': { pt: 0.5 } }}
                control={<Checkbox checked={useNear} onChange={(e) => setUseNear(e.target.checked)} disabled={disabled} slotProps={{ input: { 'aria-describedby': 'sign-in-near-match-help' } }} />}
                label={
                  <Typography variant="body2" sx={{ pt: 0.75, overflowWrap: 'anywhere' }}>
                    Use “{nearMatch.name}” ({nearMatch.savedFor}) here and remember {nearMatch.site} for it
                  </Typography>
                }
              />
              <FormHelperText id="sign-in-near-match-help" sx={{ mx: 0, pl: '42px', overflowWrap: 'anywhere' }}>
                Adds {nearMatch.site} to that saved login, so the agent signs in with it now and next time. You type nothing.
              </FormHelperText>
            </Box>
          )}
          {!(nearMatch && useNear) && (
            <TextField
              fullWidth
              label="Username or email"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              disabled={disabled}
              slotProps={{ inputLabel: { shrink: true }, htmlInput: { autoComplete: 'username', autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false, maxLength: 4096 } }}
            />
          )}
          {!(nearMatch && useNear) && secretField('Password', 'sign-in')}
          {/* In a box: the stack's spacing would otherwise cancel the checkbox's alignment with the fields. */}
          {rememberField && !(nearMatch && useNear) && <Box>{rememberField}</Box>}
          {saveUnavailable && (
            <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }} data-testid="save-sign-in-unavailable" data-code={saveUnavailable.code}>
              Not offered to save: {saveUnavailable.text}
              {saveUnavailable.fix && (
                <>
                  {' '}
                  <SignInFixLink fix={saveUnavailable.fix} />
                </>
              )}
            </Typography>
          )}
          {saveOffer && !(nearMatch && useNear) && (
            <Box data-testid="save-sign-in">
              <FormControlLabel
                sx={{ m: 0, alignItems: 'flex-start', '& .MuiCheckbox-root': { pt: 0.5 } }}
                control={<Checkbox checked={saveSignIn} onChange={(e) => setSaveSignIn(e.target.checked)} disabled={disabled} slotProps={{ input: { 'aria-describedby': 'save-sign-in-help' } }} />}
                label={<Typography variant="body2" sx={{ pt: 0.75, overflowWrap: 'anywhere' }}>{saveOfferLabel(saveOffer.site, saveOffer.provider)}</Typography>}
              />
              <FormHelperText id="save-sign-in-help" sx={{ mx: 0, pl: '42px', overflowWrap: 'anywhere' }}>
                {saveOfferHelp()}
              </FormHelperText>
            </Box>
          )}
        </Stack>
      );
      break;
    case 'scan':
      // The live picture the server takes (#924), with its warning; Done once the code is scanned.
      primaryLabel = 'Done, I scanned it';
      field = q.id && q.scan ? <ScanPicture questionId={q.id} scan={q.scan} /> : null;
      break;
    case 'takeover':
      primaryLabel = 'Done';
      field = (
        <>
          <Typography variant="body2" color="text.secondary">
            Take over the browser, do what is asked, then press Done.
          </Typography>
          {q.signin && (
            // A Google sign-in page (E48.5): signing the profile in for good, from the guided sign-in, keeps the next runs off this page.
            <Typography variant="body2" sx={{ mt: 1 }} data-testid="question-signin-link">
              This is Google's sign-in page.{' '}
              <Link component={RouterLink} to={signinHref(q.signin.hostId, q.signin.profile)}>
                Sign in “{q.signin.profile}” to Google
              </Link>{' '}
              on its machine, then press Done.
            </Typography>
          )}
        </>
      );
      break;
    default:
      primaryLabel = q.kind === 'confirmation' ? 'Approve' : 'Done';
  }

  // A takeover's first step is opening the browser: that is the primary action until it has been opened once.
  const openFirst = q.input === 'takeover' && canOpen && !opened;
  return (
    <Box component="form" onSubmit={submit} noValidate sx={{ mt: 2 }}>
      {q.hint?.kind === 'saved_logins_off' && (
        // E58.9: the task could have signed in by itself. One link to the task's switch; the run is not changed by it.
        <Typography variant="body2" sx={{ mb: 1.5 }} data-testid="question-saved-logins-hint">
          This task has saved logins off, and you keep saved logins.{' '}
          <Link component={RouterLink} to={`/tasks/${encodeURIComponent(q.hint.taskId)}/edit`}>
            Turn on Use my saved logins for this task
          </Link>{' '}
          so the next runs sign in by themselves.
        </Typography>
      )}
      {field}
      {openFirst
        ? actions(
            <Button variant="contained" onClick={open} disabled={disabled} sx={ACTION_SX}>
              Open the browser
            </Button>,
            <Button type="submit" variant="outlined" disabled={disabled || !ready} loading={busy} sx={ACTION_SX}>
              {primaryLabel}
            </Button>,
          )
        : actions(
            <Button type="submit" variant="contained" disabled={disabled || !ready || ruleBlocked} loading={busy} sx={ACTION_SX}>
              {primaryLabel}
            </Button>,
          )}
      {ruleField}
    </Box>
  );
}
