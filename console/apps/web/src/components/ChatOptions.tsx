import AddIcon from '@mui/icons-material/Add';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import CameraIcon from '@mui/icons-material/PhotoCameraOutlined';
import CheckIcon from '@mui/icons-material/Check';
import CloseIcon from '@mui/icons-material/Close';
import ComputerIcon from '@mui/icons-material/ComputerOutlined';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import PhotosIcon from '@mui/icons-material/ImageOutlined';
import PolicyIcon from '@mui/icons-material/TuneOutlined';
import SettingsIcon from '@mui/icons-material/SettingsOutlined';
import { Box, Divider, IconButton, Link, List, ListItemButton, ListItemIcon, ListItemText, ListSubheader, MenuItem, MenuList, Popover, Stack, Switch, Typography, useMediaQuery } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import { useId, useState, type ReactNode } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { usePlatformHost } from '@marinoscar/platform-web/core';

import { visuallyHidden, useFilePicker } from '../files/FileUploads';
import type { GivenFiles } from '../files/givenFiles';
import { pickerName, pickerPolicies } from '../policies/format';
import { usePolicyCatalog } from '../policies/usePolicyCatalog';
import type { Chat } from '../types/chat';
import { machineState, type FleetHost } from '../types/fleet';
import { useFleetHosts } from './MachinePicker';
import { ProfileSigninWarning } from './ProfileSigninWarning';

/** The run choices the composer offers: the agent policy and the machine. */
export interface ChatRunChoice {
  /** `null` follows the owner's default policy. */
  policyId: string | null;
  /** `null` is any available machine. */
  hostId: string | null;
  hostFallback: boolean;
}

/** A new chat's choice: the owner's default policy, any machine, and another machine when the chosen one is away. */
export const DEFAULT_CHOICE: ChatRunChoice = { policyId: null, hostId: null, hostFallback: true };

/** The settings of "All chat settings" the composer's dot looks at (#1603). */
export type ChatSettingsShown = Pick<Chat, 'allowedDomains' | 'confirmRiskyActions' | 'recordVideo' | 'useSavedCards'>;

/**
 * Whether a setting behind "All chat settings" differs from what a new chat gets: a site list, purchases without a question, video
 * recording or saved cards. Only the defaults the web app knows without asking the server are compared.
 */
export function hasCustomChatSettings(chat: ChatSettingsShown | null | undefined): boolean {
  if (!chat) return false;
  return chat.allowedDomains.length > 0 || chat.confirmRiskyActions === false || chat.recordVideo === true || chat.useSavedCards === true;
}

/** The policy or the machine is not the default: what "Back to defaults" undoes. */
export const hasCustomRunChoice = (choice: Pick<ChatRunChoice, 'policyId' | 'hostId'>): boolean => choice.policyId !== null || choice.hostId !== null;

/**
 * The composer's dot (#1603): on when the next run will not run as a new chat would: a chosen policy or machine (a new chat's pending
 * choice, or the open chat's own), or, for an open chat, a setting of "All chat settings". Attached files never turn it on.
 */
export function hasCustomChoice(choice: Pick<ChatRunChoice, 'policyId' | 'hostId'>, chat?: ChatSettingsShown | null): boolean {
  return hasCustomRunChoice(choice) || hasCustomChatSettings(chat);
}

export interface ChatOptionsProps extends ChatRunChoice {
  /** Only what changed. */
  onChange: (change: Partial<ChatRunChoice>) => void;
  /** Open every setting of the chat (the settings dialog). */
  onOpenSettings?: () => void;
  disabled?: boolean;
  /** The chat's browser profile: a warning shows while it is not signed in to Google on the machine (E48.5). */
  profile?: string;
  /** The open chat's settings: "All chat settings" and the dot are marked when one is not a new chat's. Absent for a new chat. */
  chat?: ChatSettingsShown | null;
  /** The files given with the message: the Camera, Photos and Files rows add to them. Absent or unavailable: no attach rows. */
  given?: GivenFiles;
  /** A message is being sent: the attach rows wait. */
  sending?: boolean;
}

type View = 'root' | 'policy' | 'machine';

// 48 px at every width: MUI's menu rows drop to `auto` from `sm`, so the height is set per breakpoint too.
const ROW = { minHeight: { xs: 48, sm: 48 } } as const;
const ICON = { minWidth: '40px !important', color: 'text.primary' } as const;

/** A machine's name for a chip or a row, with its state when it is not online. */
function hostLabel(hosts: readonly FleetHost[], hostId: string | null): string {
  if (!hostId) return 'Any machine';
  const host = hosts.find((h) => h.id === hostId);
  return host?.name ?? hostId.slice(0, 8);
}

/**
 * The composer's "+" (#713, #1603): one button left of the field, and the menu it opens above it at every width. The menu adds a
 * file (Camera and Photos on a phone, then Files), shows the agent policy and the machine with their current value, and opens every
 * chat setting. Nothing of it is drawn in the composer itself: a dot on the "+" is the one sign that the next run will not run as a
 * new chat would, and the menu marks which row is not the default.
 */
export function ChatOptions({ policyId, hostId, hostFallback, onChange, onOpenSettings, disabled = false, profile = 'default', chat = null, given, sending = false }: ChatOptionsProps) {
  const { viewer } = usePlatformHost();
  const theme = useTheme();
  const isPhone = useMediaQuery(theme.breakpoints.down('sm'));
  const canPickPolicy = viewer.hasPermission('agent_policies:read');
  const catalog = usePolicyCatalog({ withTiers: false });
  const hosts = useFleetHosts();
  const menuId = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [view, setView] = useState<View>('root');
  const open = anchor !== null;

  const close = () => setAnchor(null);

  // The pickers live outside the menu: a row closes the menu and opens its picker in the same tap.
  const addFiles = (files: File[]) => given?.add(files);
  const camera = useFilePicker(addFiles, { multiple: false, accept: 'image/*', capture: 'environment', testId: 'camera-picker-input' });
  const photos = useFilePicker(addFiles, { accept: 'image/*', testId: 'photos-picker-input' });
  const files = useFilePicker(addFiles);
  const canAttach = given?.available === true;

  const fallbackPolicy = catalog.byId(catalog.defaultId);
  const chosenPolicy = policyId ? catalog.byId(policyId) : fallbackPolicy;
  const policyValue = policyId ? (chosenPolicy?.name ?? 'Unavailable policy') : (fallbackPolicy?.name ?? 'Default');
  const chosenHost = hostId ? hosts.find((h) => h.id === hostId) : undefined;
  const hostOffline = chosenHost !== undefined && machineState(chosenHost) !== 'online';
  const machineValue = hostId === null ? 'Any' : `${hostLabel(hosts, hostId)}${hostOffline && chosenHost ? ` (${machineState(chosenHost)})` : ''}`;
  const runCustom = hasCustomRunChoice({ policyId, hostId });
  const settingsCustom = hasCustomChatSettings(chat);
  const dot = runCustom || settingsCustom;

  const pickPolicy = (next: string | null) => {
    close();
    if (next !== policyId) onChange({ policyId: next });
  };
  const pickHost = (next: string | null) => {
    close();
    if (next !== hostId) onChange({ hostId: next });
  };
  const attach = (picker: { open: () => void }) => {
    picker.open();
    close();
  };

  const header = (title: string) => (
    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', px: 0.5, pt: 0.5 }}>
      <IconButton aria-label="Back" onClick={() => setView('root')} sx={{ width: 44, height: 44 }}>
        <ArrowBackIcon fontSize="small" />
      </IconButton>
      <Typography variant="subtitle2" component="h2">
        {title}
      </Typography>
    </Stack>
  );
  const check = (on: boolean) => <ListItemIcon sx={{ minWidth: 32 }}>{on ? <CheckIcon fontSize="small" color="primary" /> : null}</ListItemIcon>;

  let content: ReactNode;
  if (view === 'policy') {
    // Only the policies that are on, plus this chat's own choice marked "(off)" (#1453).
    const offered = pickerPolicies(catalog.policies, policyId);
    const builtins = offered.filter((p) => p.builtin);
    const own = offered.filter((p) => !p.builtin);
    content = (
      <>
        {header('Agent policy')}
        <List dense aria-label="Agent policy" sx={{ pt: 0 }}>
          <ListItemButton sx={ROW} selected={policyId === null} onClick={() => pickPolicy(null)}>
            {check(policyId === null)}
            <ListItemText primary={`Default${fallbackPolicy ? ` (${fallbackPolicy.name})` : ''}`} secondary="Your default policy" />
          </ListItemButton>
          {builtins.length > 0 && <ListSubheader sx={{ lineHeight: '32px' }}>Built-in</ListSubheader>}
          {builtins.map((p) => (
            <ListItemButton key={p.id} sx={ROW} selected={policyId === p.id} onClick={() => pickPolicy(p.id)}>
              {check(policyId === p.id)}
              <ListItemText primary={pickerName(p)} />
              <LockOutlinedIcon fontSize="inherit" sx={{ color: 'text.secondary' }} aria-hidden />
            </ListItemButton>
          ))}
          {own.length > 0 && <ListSubheader sx={{ lineHeight: '32px' }}>Your policies</ListSubheader>}
          {own.map((p) => (
            <ListItemButton key={p.id} sx={ROW} selected={policyId === p.id} onClick={() => pickPolicy(p.id)}>
              {check(policyId === p.id)}
              <ListItemText primary={pickerName(p)} />
            </ListItemButton>
          ))}
        </List>
        <Box sx={{ px: 2, pb: 1.5 }}>
          <Link component={RouterLink} to="/settings/agent-policies" variant="body2" onClick={close}>
            Manage policies
          </Link>
        </Box>
      </>
    );
  } else if (view === 'machine') {
    content = (
      <>
        {header('Machine')}
        <List dense aria-label="Machine" sx={{ pt: 0 }}>
          <ListItemButton sx={ROW} selected={hostId === null} onClick={() => pickHost(null)}>
            {check(hostId === null)}
            <ListItemText primary="Any available machine" secondary="Home machines first" />
          </ListItemButton>
          {hosts.map((h) => {
            const state = machineState(h);
            return (
              <ListItemButton key={h.id} sx={ROW} selected={hostId === h.id} onClick={() => pickHost(h.id)}>
                {check(hostId === h.id)}
                <ListItemText primary={h.name} secondary={state} />
                <Box component="span" aria-hidden sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: state === 'online' ? 'success.main' : 'text.disabled' }} />
              </ListItemButton>
            );
          })}
          {hostId && !chosenHost && hosts.length > 0 && (
            <ListItemButton sx={ROW} selected>
              {check(true)}
              <ListItemText primary={hostId.slice(0, 8)} secondary="Not in your fleet" />
            </ListItemButton>
          )}
        </List>
        <ProfileSigninWarning hosts={hosts} hostId={hostId} profile={profile} dense onNavigate={close} />
        {hostId && (
          <>
            <Divider />
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', px: 2, py: 1 }}>
              <Typography variant="body2" sx={{ flex: 1 }} id="chat-options-fallback">
                If it is unavailable, use another available machine
              </Typography>
              <Switch checked={hostFallback} disabled={disabled} onChange={(e) => onChange({ hostFallback: e.target.checked })} slotProps={{ input: { 'aria-labelledby': 'chat-options-fallback' } }} />
            </Stack>
          </>
        )}
      </>
    );
  } else {
    // A value on the right of its row: the default in the secondary colour, a choice of the owner's tinted with the dot.
    const value = (text: string, custom: boolean, warn = false) => (
      <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, flex: '0 1 auto', ml: 1.5, fontSize: 13, fontWeight: custom ? 600 : 400, color: warn ? 'warning.main' : custom ? 'primary.main' : 'text.secondary' }}>
        {custom && <Box component="span" aria-hidden sx={{ flex: 'none', width: 8, height: 8, borderRadius: '50%', bgcolor: 'primary.main' }} />}
        <Box component="span" sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {text}
        </Box>
        {custom && (
          <Box component="span" sx={visuallyHidden}>
            , not the default
          </Box>
        )}
      </Box>
    );
    const label = (text: string) => <ListItemText primary={text} sx={{ flex: '1 0 auto', my: 0 }} slotProps={{ primary: { noWrap: true, sx: { fontSize: 16 } } }} />;
    const rows: ReactNode[] = [];
    if (canAttach) {
      if (isPhone) {
        rows.push(
          <MenuItem key="camera" sx={ROW} disabled={sending} onClick={() => attach(camera)}>
            <ListItemIcon sx={ICON}>
              <CameraIcon />
            </ListItemIcon>
            {label('Camera')}
          </MenuItem>,
          <MenuItem key="photos" sx={ROW} disabled={sending} onClick={() => attach(photos)}>
            <ListItemIcon sx={ICON}>
              <PhotosIcon />
            </ListItemIcon>
            {label('Photos')}
          </MenuItem>,
        );
      }
      rows.push(
        <MenuItem key="files" sx={ROW} disabled={sending} onClick={() => attach(files)}>
          <ListItemIcon sx={ICON}>
            <AttachFileIcon />
          </ListItemIcon>
          {label(isPhone ? 'Files' : 'Attach a file')}
        </MenuItem>,
        <Divider key="d1" sx={{ my: '6px !important' }} />,
      );
    }
    if (canPickPolicy) {
      rows.push(
        <MenuItem key="policy" sx={ROW} onClick={() => setView('policy')}>
          <ListItemIcon sx={ICON}>
            <PolicyIcon />
          </ListItemIcon>
          {label('Agent policy')}
          {value(policyValue, policyId !== null)}
        </MenuItem>,
      );
    }
    rows.push(
      <MenuItem key="machine" sx={ROW} onClick={() => setView('machine')}>
        <ListItemIcon sx={ICON}>
          <ComputerIcon />
        </ListItemIcon>
        {label('Machine')}
        {value(machineValue, hostId !== null, hostOffline)}
      </MenuItem>,
    );
    if (onOpenSettings) {
      rows.push(
        <Divider key="d2" sx={{ my: '6px !important' }} />,
        <MenuItem
          key="settings"
          sx={ROW}
          onClick={() => {
            close();
            onOpenSettings();
          }}
        >
          <ListItemIcon sx={ICON}>
            <SettingsIcon />
          </ListItemIcon>
          {label('All chat settings')}
          {settingsCustom && (
            <>
              <Box component="span" aria-hidden sx={{ flex: 'none', ml: 1.5, width: 8, height: 8, borderRadius: '50%', bgcolor: 'primary.main' }} />
              <Box component="span" sx={visuallyHidden}>
                , some are not the default
              </Box>
            </>
          )}
        </MenuItem>,
      );
    }
    if (runCustom) {
      rows.push(
        <MenuItem
          key="reset"
          sx={{ minHeight: { xs: 44, sm: 44 }, pl: '56px', color: 'primary.main', fontWeight: 600, fontSize: 14 }}
          onClick={() => {
            close();
            onChange({ ...DEFAULT_CHOICE });
          }}
        >
          Back to defaults
        </MenuItem>,
      );
    }
    content = (
      <>
        <MenuList id={menuId} aria-label="Chat options" autoFocusItem={open} sx={{ py: 1 }}>
          {rows}
        </MenuList>
        <ProfileSigninWarning hosts={hosts} hostId={hostId} profile={profile} dense onNavigate={close} />
      </>
    );
  }

  return (
    <>
      <IconButton
        aria-label={dot ? 'Chat options, some settings are not the default' : 'Chat options'}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={(e) => {
          setView('root');
          setAnchor(e.currentTarget);
        }}
        sx={{
          flex: 'none',
          width: 40,
          height: 40,
          color: 'text.primary',
          bgcolor: open ? 'action.selected' : 'action.hover',
          '&:hover': { bgcolor: 'action.selected' },
          '&::before': { content: '""', position: 'absolute', inset: -2 },
        }}
      >
        {open ? <CloseIcon /> : <AddIcon />}
        {dot && (
          <Box
            component="span"
            aria-hidden
            data-testid="chat-options-dot"
            sx={{ position: 'absolute', top: 1, right: 1, width: 10, height: 10, borderRadius: '50%', bgcolor: 'primary.main', border: 2, borderColor: 'background.paper', boxSizing: 'content-box' }}
          />
        )}
      </IconButton>
      {camera.input}
      {photos.input}
      {files.input}
      <Popover
        open={open}
        anchorEl={anchor}
        onClose={close}
        anchorOrigin={{ vertical: 'top', horizontal: 'left' }}
        transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        marginThreshold={12}
        slotProps={{ paper: { 'aria-label': 'Chat options', sx: { width: 'min(300px, calc(100vw - 24px))', maxHeight: '70dvh', borderRadius: '22px', mt: -1, backgroundImage: 'none' } } }}
      >
        {content}
      </Popover>
    </>
  );
}
