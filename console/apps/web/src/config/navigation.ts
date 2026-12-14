import AdminPanelSettingsIcon from '@mui/icons-material/AdminPanelSettings';
import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import AssignmentOutlinedIcon from '@mui/icons-material/AssignmentOutlined';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutlineOutlined';
import DnsOutlinedIcon from '@mui/icons-material/DnsOutlined';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import PlayCircleOutlineIcon from '@mui/icons-material/PlayCircleOutlined';
import InboxOutlinedIcon from '@mui/icons-material/InboxOutlined';
import SettingsIcon from '@mui/icons-material/Settings';
import type { ShellNavigation } from '@marinoscar/platform-web/shell/headless';

import { useInboxBadge } from '../components/InboxCountProvider';
import { sliceConsolePermissions } from '../slices/manifest';
import { ADMIN_SECTIONS } from './adminSections';
import { USER_SETTINGS_SECTIONS } from './userSettingsSections';

/**
 * The app's navigation, declared once: the platform shell's rail and user menu
 * draw these (the phone bottom bar draws `PHONE_NAVIGATION`), the compact AppBar
 * drills into the two settings hubs, and the rail lists the admin cards on
 * `/admin/*` (Console mode). Every `permission` is the exact string the API
 * enforces; the Console shows for anyone who can open one of its cards.
 */
export const NAVIGATION: ShellNavigation<'chat' | 'inbox' | 'tasks' | 'runs' | 'files' | 'kgraph' | 'fleet' | 'settings' | 'console'> = {
  destinations: [
    // Chat is the home (#713): `/` is a new chat, and every chat is under `/chat`.
    { key: 'chat', label: 'Chat', compactLabel: 'Chat', Icon: ChatBubbleOutlineIcon, path: '/', permission: 'chat:read' },
    // Chat, Tasks and Runs are the console's main things (#1353): first on the rail and the phone bar.
    { key: 'tasks', label: 'Tasks', compactLabel: 'Tasks', Icon: AssignmentOutlinedIcon, path: '/tasks', permission: 'tasks:read' },
    { key: 'runs', label: 'Runs', compactLabel: 'Runs', Icon: PlayCircleOutlineIcon, path: '/runs', permission: 'runs:read' },
    { key: 'inbox', label: 'Inbox', compactLabel: 'Inbox', Icon: InboxOutlinedIcon, path: '/inbox', permission: 'runs:read', badge: useInboxBadge },
    // Agent files (E57.5, #1138): `files:read` is what GET /api/files enforces. On a phone it is in the user menu, as Fleet is.
    { key: 'files', label: 'Files', compactLabel: 'Files', Icon: FolderOutlinedIcon, path: '/files', permission: 'files:read' },
    // The Knowledge Graph (E46.20): only while the deployment's and the viewer's own switch are on (the `kgraph` feature, App.tsx).
    { key: 'kgraph', label: 'Knowledge Graph', compactLabel: 'Learned', Icon: AccountTreeOutlinedIcon, path: '/kgraph', permission: 'kgraph:read', feature: 'kgraph' },
    { key: 'fleet', label: 'Fleet', compactLabel: 'Fleet', Icon: DnsOutlinedIcon, path: '/fleet', permission: 'fleet:read' },
    { key: 'settings', label: 'Settings', compactLabel: 'Settings', Icon: SettingsIcon, path: '/settings' },
    {
      key: 'console',
      label: 'Administration',
      compactLabel: 'Admin',
      Icon: AdminPanelSettingsIcon,
      path: '/admin/settings',
      anyPermission: ['system_settings:read', 'fabric_config:read', 'users:read', 'org_members:read', 'organizations:read', 'jobs:read', 'kgraph:admin', ...sliceConsolePermissions],
      pinned: true,
    },
  ],
  destinationRoutes: { chat: ['/', '/chat'], inbox: ['/inbox'], tasks: ['/tasks'], runs: ['/runs'], files: ['/files'], kgraph: ['/kgraph'], fleet: ['/fleet'], settings: ['/settings'], console: ['/admin'] },
  settingsSurfaces: [
    { sections: ADMIN_SECTIONS, hubPath: '/admin/settings', hubTitle: 'Administration' },
    { sections: USER_SETTINGS_SECTIONS, hubPath: '/settings', hubTitle: 'Settings' },
  ],
  console: { prefix: '/admin', sections: ADMIN_SECTIONS },
};

/** The daily destinations of the phone bottom bar (below `sm`), in this order: four tabs, so there is no "More" (#1353). */
export const PHONE_BAR_KEYS = ['chat', 'tasks', 'runs', 'inbox'] as const;

/**
 * What the user menu (the avatar) lists (E63.3, #1496): every destination but
 * the bottom bar's four (Chat, Tasks, Runs, Inbox), which are always one tap
 * away on a phone and on the rail from a tablet up. On a phone that leaves
 * Files, Fleet, the Knowledge Graph (while on), Settings and Administration,
 * then Sign out. Memories, Saved logins, Accounts and tools, Getting started
 * and the Android app are Settings cards, not menu rows.
 */
export const USER_MENU_NAVIGATION: typeof NAVIGATION = {
  ...NAVIGATION,
  destinations: NAVIGATION.destinations.filter((destination) => !(PHONE_BAR_KEYS as readonly string[]).includes(destination.key)),
};

/**
 * What the phone bottom bar draws: Chat, Tasks, Runs and Inbox (#486, #713,
 * #1353). The shell's bar shows `maxItems` (4) destinations, so all four are
 * tabs and there is no "More". Chat comes first because it is the home; Tasks
 * and Runs are the console's main things; Inbox carries the badge of what the
 * agent is waiting for. Files, Fleet, Settings and Administration stay
 * reachable on a phone from the user menu (`USER_MENU_NAVIGATION`). The routes table is the full one, so on `/files` no tab is
 * marked active. (The Overview page was removed in E63.2, #1495.)
 */
export const PHONE_NAVIGATION: typeof NAVIGATION = {
  ...NAVIGATION,
  // In the order of `PHONE_BAR_KEYS`, which is not the rail's order.
  destinations: PHONE_BAR_KEYS.flatMap((key) => NAVIGATION.destinations.filter((destination) => destination.key === key)),
};
