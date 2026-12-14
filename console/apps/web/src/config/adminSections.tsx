import BoltOutlinedIcon from '@mui/icons-material/BoltOutlined';
import InsightsOutlinedIcon from '@mui/icons-material/InsightsOutlined';
import HistoryOutlinedIcon from '@mui/icons-material/HistoryOutlined';
import AutoDeleteOutlinedIcon from '@mui/icons-material/AutoDeleteOutlined';
import VideocamOutlinedIcon from '@mui/icons-material/VideocamOutlined';
import { alertsAdminCards } from '@marinoscar/platform-web/alerts/ui';
import { doctorSettingsPage } from '@marinoscar/platform-web/doctor/ui';
import { identityAdminSections } from '@marinoscar/platform-web/identity/ui';
import { jobsAdminSections } from '@marinoscar/platform-web/jobs/ui';
import type { SettingsSectionDef } from '@marinoscar/platform-web/settings/ui';
import { DANGER_ZONE_GROUP_LABEL } from '@marinoscar/platform-web/user-data/headless';
import { factoryResetSettingsPage } from '@marinoscar/platform-web/user-data/ui';
import { webhooksAdminSections } from '@marinoscar/platform-web/webhooks/ui';

import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import MenuBookOutlinedIcon from '@mui/icons-material/MenuBookOutlined';
import HubOutlinedIcon from '@mui/icons-material/HubOutlined';
import LeaderboardOutlinedIcon from '@mui/icons-material/LeaderboardOutlined';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import PhoneInTalkOutlinedIcon from '@mui/icons-material/PhoneInTalkOutlined';
import TravelExploreOutlinedIcon from '@mui/icons-material/TravelExploreOutlined';
import LinkOutlinedIcon from '@mui/icons-material/LinkOutlined';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import LayersOutlinedIcon from '@mui/icons-material/LayersOutlined';
import PaidOutlinedIcon from '@mui/icons-material/PaidOutlined';
import SmartToyOutlinedIcon from '@mui/icons-material/SmartToyOutlined';
import SpeedOutlinedIcon from '@mui/icons-material/SpeedOutlined';

import { composeSections } from '../slices/sections';
import { sliceAdminCards } from '../slices/manifest';
import { ALERTS_ENABLED, WEBHOOKS_ENABLED } from './userSettingsSections';

/**
 * The groups of Administration, by intent (E63.6, #1499), in this order: what
 * to set up first, the limits, how long things are kept, the deployment's
 * feature switches, the reports, then Access, Operations and Observability,
 * with the Danger Zone LAST. The optional slices (`packages/shared/slices.json`)
 * append their cards to these groups in `src/slices/<id>.tsx` (Observability is
 * the telemetry slice's own). At most 11 cards in a group, and only Setup and
 * Operations hold more than 5 (`registries.test.ts` checks both).
 */
export const ADMIN_GROUPS = ['Setup', 'Limits', 'Retention', 'Features', 'Reports', 'Access', 'Operations', 'Observability', DANGER_ZONE_GROUP_LABEL] as const;

const CORE_ADMIN_SECTIONS: SettingsSectionDef[] = [
  {
    label: 'Setup',
    cards: [
      {
        title: 'Browser fabric',
        description: 'The browsers the agent uses run on the Hexactra Fabric: its control plane\'s URL and service token.',
        Icon: HubOutlinedIcon,
        path: '/admin/settings/fabric',
        permission: 'fabric_config:read',
      },
      // Google and Microsoft apps (E39.2; "Connections" until E63.4, #1497): the deployment's apps at Google and Microsoft. `system_settings:read` is what
      // GET /api/connections/admin/apps enforces; saving needs `:write`, checked in the page. Never a user's connections.
      {
        title: 'Google and Microsoft apps',
        description: "The apps at Google and Microsoft through which your users give the agent their accounts: client ids, secrets, redirect URIs and a switch for each provider.",
        Icon: LinkOutlinedIcon,
        path: '/admin/settings/connections',
        permission: 'system_settings:read',
      },
      // Web search (E50.5, #975): `system_settings:read` is what GET /api/web-search/admin enforces; saving and the deployment's key
      // need `system_settings:write`, checked in the page.
      {
        title: 'Web search',
        description: "The search providers the agent uses instead of a browser, whether everyone may use the deployment's key, users' own keys, the limits and the usage.",
        Icon: TravelExploreOutlinedIcon,
        path: '/admin/settings/web-search',
        permission: 'system_settings:read',
      },
    ],
  },
  // Limits: the most a run, an AI app or a model may cost or use here. Each Limits, Retention and Features card on
  // `system_settings:read` is a namespace of the system settings document (`GET /api/system-settings`); saving (`:write`) is gated in the page.
  {
    label: 'Limits',
    cards: [
      {
        title: 'Agent budget ceilings',
        description: 'The most any run may spend on this deployment, whatever its policy says, including Unlimited policies.',
        Icon: SpeedOutlinedIcon,
        path: '/admin/settings/agent-ceilings',
        permission: 'system_settings:read',
      },
      // AI app limits (#464, #465; "AI app limits" until E63.4, #1497): the `mcp` namespace of the system settings document
      // (GET /api/system-settings): the kill switches, the per-app ceilings and the rate limits,
      // the sensitive sites; plus every user's connected apps and their activity, gated in the page
      // (oauth_clients:read, mcp_activity:read). The route stays /admin/settings/ai-app-limits.
      {
        title: 'AI app limits',
        description: 'How ChatGPT, Claude and agent frameworks can use Hexactra here: the kill switch, rate limits and per-app ceilings, sensitive sites, every connected app and what they did.',
        Icon: SmartToyOutlinedIcon,
        path: '/admin/settings/ai-app-limits',
        permission: 'system_settings:read',
      },
      {
        title: 'Model prices',
        description: 'What each model costs per million tokens, for run cost, cost budgets and the AI usage report.',
        Icon: PaidOutlinedIcon,
        path: '/admin/settings/agent-pricing',
        permission: 'system_settings:read',
      },
      {
        title: 'Agent model tiers',
        description: 'The deployment default for the Fast, Standard and Frontier tiers: model, reasoning effort, output cap and fallback.',
        Icon: LayersOutlinedIcon,
        path: '/admin/settings/agent-model-tiers',
        permission: 'system_settings:read',
        feature: 'ai',
      },
    ],
  },
  // Retention: how long what runs leave behind is kept. Four pages, one group (a settings page is never a tab of another).
  {
    label: 'Retention',
    cards: [
      // Run retention (#422): the `runs` namespace of the system settings document.
      {
        title: 'Run history limit',
        description: "The most days any user's finished runs are kept, whatever their own setting says.",
        Icon: AutoDeleteOutlinedIcon,
        path: '/admin/settings/run-history',
        permission: 'system_settings:read',
      },
      // Run recordings (E45.6, #761): the `recordings` namespace of the system settings document: how long the videos of runs are kept.
      {
        title: 'Run recordings',
        description: 'How long the videos of recorded runs are kept (30 days by default, or indefinitely), and the longest one may be.',
        Icon: VideocamOutlinedIcon,
        path: '/admin/settings/run-recordings',
        permission: 'system_settings:read',
      },
      // Request history (E40.4): the `questions` namespace of the system settings document.
      {
        title: 'Request history',
        description: 'How long the history of what agents asked is kept (7 days by default), and how long a question waits for an answer.',
        Icon: HistoryOutlinedIcon,
        path: '/admin/settings/request-history',
        permission: 'system_settings:read',
      },
      // Agent files (E57.3, #1136), appended: `system_settings:read` is what GET /api/admin/files/settings enforces.
      {
        title: 'Agent files',
        description: 'Whether the agent may hold files, how many hours a file is kept (24 by default), the largest file and the storage per owner, with what is stored now.',
        Icon: FolderOutlinedIcon,
        path: '/admin/settings/agent-files',
        permission: 'system_settings:read',
      },
    ],
  },
  // Features: the deployment switches for what the agent may use, each also switched by every user.
  {
    label: 'Features',
    cards: [
      // The Knowledge Graph (E46.20): the deployment switch, off by default, and its audit, suspension and pacing rules.
      // `kgraph:admin` is what GET and PUT /api/admin/kgraph/settings enforce.
      {
        title: 'Knowledge Graph for everyone',
        description: "Allow saved tasks to learn their steps and repeat them without the model (off by default), how often they are checked with AI only, when one is suspended, and their pacing.",
        Icon: AccountTreeOutlinedIcon,
        path: '/admin/settings/kgraph',
        permission: 'kgraph:admin',
      },
      // Skills (#1008): the `skills` namespace of the system settings document: the deployment's switch, on by default.
      {
        title: 'Skills for everyone',
        description: "Whether your users' skills (their written guidance for kinds of jobs) are offered to their runs and chats. On by default.",
        Icon: MenuBookOutlinedIcon,
        path: '/admin/settings/skills',
        permission: 'system_settings:read',
      },
      // The decision model (E62.15, #1412), appended: `system_settings:read` is what GET /api/admin/decision-model enforces; saving and Test
      // need `system_settings:write`, checked in the page.
      {
        title: 'Decision model for everyone',
        description: "Let a fast decision model take the agent's routine steps (experimental, off by default): the backend, OpenAI Decisions by default, its model, its key and a test.",
        Icon: BoltOutlinedIcon,
        path: '/admin/settings/decision-model',
        permission: 'system_settings:read',
      },
      // Secrets (#593): the `secrets` namespace of the system settings document (the kill switch, off by default),
      // the default Vault, and counts. `system_settings:read` is what GET /api/secrets/admin/summary and
      // GET /api/secrets/vault/default-client enforce; the switch and the default need `:write`, checked in the page.
      {
        title: 'Saved logins for everyone',
        description: "Whether the agent may sign in with your users' saved logins (the kill switch), the default Vault they connect to, and how much it is used.",
        Icon: KeyOutlinedIcon,
        path: '/admin/settings/secrets',
        permission: 'system_settings:read',
      },
      // Voice (E64.15, #1518), appended (Setup holds its 11): the deployment's phone switch, off by default. `system_settings:read` is what GET /api/voice/admin enforces; saving, the keys and Test need `:write`.
      {
        title: 'Voice',
        description: 'Phone calls the agent places: the switch, the telephony, voice model and call engine providers, their keys, settings and Test.',
        Icon: PhoneInTalkOutlinedIcon,
        path: '/admin/settings/voice',
        permission: 'system_settings:read',
      },
    ],
  },
  // Reports: what everyone's runs and AI calls did and cost. The AI slice appends AI Usage (the platform's report).
  {
    label: 'Reports',
    cards: [
      // AI usage and cost for everyone (#734): `ai_config:read` is what GET /api/usage/report?scope=all enforces.
      {
        title: 'AI usage & cost',
        description: "Every user's AI tokens and what they cost, by day or month, model, feature and user. Export as CSV.",
        Icon: InsightsOutlinedIcon,
        path: '/admin/settings/usage',
        permission: 'ai_config:read',
      },
      // Runs analytics for everyone (E53.5, #1073), appended: `run_stats:read_all` is what GET /api/admin/runs/stats enforces.
      {
        title: 'Runs analytics',
        description: "Every user's runs at a glance: counts, success, working time, tokens and cost per user, task, policy and stop reason. Aggregates only.",
        Icon: InsightsOutlinedIcon,
        path: '/admin/runs/analytics',
        permission: 'run_stats:read_all',
      },
      // Benchmarks (E44.5, #743): `benchmarks:read` is what GET /api/benchmarks enforces; starting, cancelling and
      // deleting need `benchmarks:run`, checked in the pages.
      {
        title: 'Benchmarks',
        description: 'Run the built-in challenges under several agent policies on a node and compare success, reliability, speed, tokens and cost.',
        Icon: LeaderboardOutlinedIcon,
        path: '/admin/settings/benchmarks',
        permission: 'benchmarks:read',
      },
    ],
  },
  // `OAuth clients` (#459: the OAuth server ChatGPT and Claude sign in through) is appended last; the server ships off at run time.
  { label: 'Access', cards: [...identityAdminSections.access, ...identityAdminSections.organizations, ...identityAdminSections.oauthClients] },
  {
    label: 'Operations',
    cards: [
      // The fleet page needs the nodes control plane, which the starter does not mount.
      ...jobsAdminSections.operations.filter((card) => card.path !== '/admin/settings/workers'),
      { ...doctorSettingsPage.card, Icon: doctorSettingsPage.Icon },
      // The deployment's own webhooks, titled apart from each user's Settings → Webhooks (E63.4, #1497: no two cards share a title).
      ...(WEBHOOKS_ENABLED ? webhooksAdminSections.operations.map((card) => (card.title === 'Webhooks' ? { ...card, title: 'System webhooks' } : card)) : []),
      // Alerts: rules (browser host offline, schedule failing, run budget, …) and incidents.
      // `alerts:read` is what every read route of `/api/admin/alerts` enforces; writes are gated in the page.
      ...(ALERTS_ENABLED ? alertsAdminCards : []),
      // What is deployed here: versions, the deploy record, the database and the fabric.
      // `system_settings:read` is what the host slice's `GET /api/admin/about` enforces.
      {
        title: 'About',
        description: 'What is deployed here: versions, the last deploy and its history, the database and the Fabric.',
        Icon: InfoOutlinedIcon,
        path: '/admin/settings/about',
        permission: 'system_settings:read',
      },
    ],
  },
  // `Danger Zone` stays LAST (docs/specs/settings-ui.md): new groups go above it.
  { label: DANGER_ZONE_GROUP_LABEL, cards: [{ ...factoryResetSettingsPage.card, Icon: factoryResetSettingsPage.Icon }] },
];

/**
 * The admin settings hub (`/admin/settings`), as data. Every card's
 * `permission` is the exact string the API route enforces. The packaged
 * slices ship their cards; the app decides where they go. A core card is
 * appended above; an optional slice's card is declared in `src/slices/<id>.tsx`.
 */
export const ADMIN_SECTIONS: SettingsSectionDef[] = composeSections(CORE_ADMIN_SECTIONS, sliceAdminCards);
