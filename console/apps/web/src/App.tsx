import { APP_NAME } from '@app/shared';
import { Box, CircularProgress } from '@mui/material';
import { Fragment, Suspense, lazy, type ComponentType, type ReactNode } from 'react';
import { Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { DoctorPage } from '@marinoscar/platform-web/doctor/ui';
import {
  AuthProvider,
  createIdentityApi,
  createOAuthServerApi,
  IdentityWebAdaptersProvider,
  OAuthServerStatusProvider,
  RequireAuth,
  RequirePermission,
  useOAuthServerFeature,
  useOrgsFeature,
  usePermissions,
} from '@marinoscar/platform-web/identity/headless';
import {
  ActivateDevicePage,
  AuthCallbackPage,
  ConnectedAppsPage,
  LoginPage,
  OAuthClientsPage,
  OAuthConsentPage,
  OAuthErrorPage,
  OrganizationPage,
  OrganizationsPage,
  UserTokensPage,
  UsersPage,
} from '@marinoscar/platform-web/identity/ui';
import { JobInsightsPage, JobsPage } from '@marinoscar/platform-web/jobs/ui';
import { registerSettingsFeature, useSettingsFeatures } from '@marinoscar/platform-web/settings/headless';
import { SettingsHub, type SettingsHubProps } from '@marinoscar/platform-web/settings/ui';
import { FactoryResetPage, OffboardOrganizationButton, UserDangerZonePage, factoryResetSettingsPage } from '@marinoscar/platform-web/user-data/ui';
import { ShellProviders, type ShellProvider } from '@marinoscar/platform-web/shell/headless';
import { AboutPage, InstallPrompt } from '@marinoscar/platform-web/host/ui';
import { ShellAppBar, ShellBottomNav, ShellLayout, ShellUserMenu } from '@marinoscar/platform-web/shell/ui';
import { UserTimeZoneSync } from '@marinoscar/platform-web/timezone/headless';
import type { ReactElement } from 'react';

import { api, platformApi } from './api';
import { ADMIN_SECTIONS } from './config/adminSections';
import { NAVIGATION, PHONE_NAVIGATION, USER_MENU_NAVIGATION } from './config/navigation';
import { USER_SETTINGS_SECTIONS } from './config/userSettingsSections';
import { WebhooksPage } from '@marinoscar/platform-web/webhooks/ui';
import { AlertsPage } from '@marinoscar/platform-web/alerts/ui';

import { BrandLogo, BrandMark } from './components/BrandLogo';
import { InboxCountProvider } from './components/InboxCountProvider';
import { mcpScopeIcon } from './components/McpScopeIcon';
import { ALERTS_ENABLED, WEBHOOKS_ENABLED } from './config/userSettingsSections';
import { FabricConnectionPage } from './pages/FabricConnectionPage';
import { DesktopPage } from './pages/DesktopPage';
import { FleetPage } from './pages/FleetPage';
import { SigninQueuePage } from './pages/SigninQueuePage';
import { ChatPage } from './pages/ChatPage';
import { InboxPage } from './pages/InboxPage';
import { QuestionPage } from './pages/QuestionPage';
import { RunDetailPage } from './pages/RunDetailPage';
import { RunsPage } from './pages/RunsPage';
import { TaskCreatePage } from './pages/TaskCreatePage';
import { TaskBuilderPage } from './pages/TaskBuilderPage';
import { TASK_BUILDER_ENABLED } from './components/useStartTaskBuilder';
import { TaskDetailPage } from './pages/TaskDetailPage';
import { TaskEditPage } from './pages/TaskEditPage';
import { TaskImprovementPage } from './pages/TaskImprovementPage';
import { TasksPage } from './pages/TasksPage';
import { AgentPoliciesPage } from './pages/AgentPoliciesPage';
import { MemoriesPage } from './pages/MemoriesPage';
import { SkillsAdminPage, SkillsPage } from './pages/SkillsPage';
import { FilesPage } from './pages/FilesPage';
import { AgentPolicyEditorPage } from './pages/AgentPolicyEditorPage';
import { ModelTiersPage } from './pages/ModelTiersPage';
import { HelperModelsPage } from './pages/HelperModelsPage';
import { AgentCeilingsPage } from './pages/AgentCeilingsPage';
import { RunHistorySettingsPage } from './pages/RunHistorySettingsPage';
import { AdminUsagePage, MyUsagePage } from './pages/UsagePage';
import { AdminRunAnalyticsPage, MyRunAnalyticsPage } from './pages/RunAnalyticsPage';
import { RunReviewPage } from './pages/RunReviewPage';
import { BenchmarkComparePage } from './pages/BenchmarkComparePage';
import { BenchmarkNewPage } from './pages/BenchmarkNewPage';
import { BenchmarkPage } from './pages/BenchmarkPage';
import { BenchmarksPage } from './pages/BenchmarksPage';
import { SavedApprovalsPage } from './pages/SavedApprovalsPage';
import { AdminSecretsPage } from './pages/AdminSecretsPage';
import { SecretsSettingsPage } from './pages/SecretsSettingsPage';
import { ConnectionsPage } from './pages/ConnectionsPage';
import { AdminConnectionsPage } from './pages/AdminConnectionsPage';
import { AiAppCeilingsPage } from './pages/AiAppCeilingsPage';
import { AiAppDetailPage } from './pages/AiAppDetailPage';
import { AiAppsPage } from './pages/AiAppsPage';
import { ConnectAiAppPage } from './pages/ConnectAiAppPage';
import { RunRetentionCeilingPage } from './pages/RunRetentionCeilingPage';
import { RecordingRetentionPage } from './pages/RecordingRetentionPage';
import { AgentFilesSettingsPage } from './pages/AgentFilesSettingsPage';
import { AdminVoicePage } from './pages/AdminVoicePage';
import { AdminWebSearchPage } from './pages/AdminWebSearchPage';
import { RequestHistorySettingsPage } from './pages/RequestHistorySettingsPage';
import { AgentPricingPage } from './pages/AgentPricingPage';
import { KgraphAdminPage } from './pages/KgraphAdminPage';
import { KgraphPage } from './pages/KgraphPage';
import { KgraphProcedurePage } from './pages/KgraphProcedurePage';
import { KgraphSettingsPage } from './pages/KgraphSettingsPage';
import { KgraphStatusProvider, useKgraphFeature } from './kgraph/KgraphStatusProvider';
import { DecisionModelStatusProvider, useDecisionModelFeature } from './decisionModel/DecisionModelStatusProvider';
import { DecisionModelAdminPage } from './pages/DecisionModelAdminPage';
import { DecisionModelSettingsPage } from './pages/DecisionModelSettingsPage';
import { ComparisonPage } from './pages/ComparisonPage';
import { AppPlatformHost } from './platformHost';
import {
  beforeLogout,
  sliceAppBarActions,
  sliceBanners,
  sliceHostedProviders,
  slicePublicRoutes,
  sliceOverlays,
  sliceRoutes,
  sliceShellProviders,
  sliceUserMenuItems,
} from './slices/manifest';
import type { SliceRoute } from './slices/slice';
import { ConfirmProvider, ToastHost } from './ui';

// The `orgs` feature: the organization cards show only in multi-organization mode.
declare module '@marinoscar/platform-web/settings/headless' {
  interface SettingsFeatureRegistry {
    orgs: true;
  }
}
registerSettingsFeature('orgs', useOrgsFeature);
// The `oauthServer` feature (#459): the Connected apps card shows only while the
// OAuth server is on (it ships off; an administrator switches it on in OAuth clients).
registerSettingsFeature('oauthServer', useOAuthServerFeature);
// The `kgraph` feature (E46.20): the Knowledge Graph's navigation entry shows only while the deployment's and the viewer's own switch are on.
registerSettingsFeature('kgraph', useKgraphFeature);
// The `decisionModel` feature (E62.15): the user's Decision model card shows only while the administrator's switch is on.
registerSettingsFeature('decisionModel', useDecisionModelFeature);

// "My saved logins" (E37.5): Vault's own pages, a separate chunk loaded when the route opens.
const SavedLoginsRoutes = lazy(() => import('./secrets/SavedLoginsRoutes'));

const spinner = (
  <Box sx={{ display: 'grid', placeItems: 'center', minHeight: '60vh' }}>
    <CircularProgress aria-label="Loading" />
  </Box>
);

/** A route behind the permission its card declares (the same string the API enforces). */
function Gate({ permission, children }: { permission: string; children: ReactElement }) {
  return (
    <RequirePermission permission={permission} fallback={<Navigate to="/" replace />}>
      {children}
    </RequirePermission>
  );
}

/** `/` (#713): chat is the home, for a person who may read chats; without `chat:read` the runs (E63.2, #1495: the Overview page is gone). */
function HomeRoute() {
  return (
    <RequirePermission permission="chat:read" fallback={<Navigate to="/runs" replace />}>
      <ChatPage />
    </RequirePermission>
  );
}

/**
 * The providers around the signed-in shell, outermost first: the enabled
 * slices' (the notification inbox, the AI config the host's feature map reads),
 * then the platform host every packaged page reads, then the providers that
 * need the host (the Inbox count behind the navigation badge, the onboarding
 * fetch). Add yours to `src/slices/<id>.tsx`.
 */
const SHELL_PROVIDERS: readonly ShellProvider[] = [...sliceShellProviders, OAuthServerStatus, AppPlatformHost, InboxCountProvider, KgraphStatusProvider, DecisionModelStatusProvider, ...sliceHostedProviders];

/** One probe per signed-in user of whether the OAuth server is on (the `oauthServer` feature). */
function OAuthServerStatus({ children }: { children: ReactNode }) {
  return <OAuthServerStatusProvider api={oauthApi}>{children}</OAuthServerStatusProvider>;
}

/** The consent page's slots: an icon per MCP scope (a warning icon on the two high-risk ones). */
const CONSENT_SLOTS = { scopeIcon: mcpScopeIcon };

/** Renders each component of a shell slot (banners, overlays, top-bar actions). */
function Slot({ components }: { components: readonly ComponentType[] }) {
  return (
    <>
      {components.map((Component, index) => (
        <Component key={index} />
      ))}
    </>
  );
}

/** The platform shell: AppBar, navigation rail or bottom bar (by width), user menu, and what the enabled slices slot in. */
function AppShell() {
  return (
    <ShellLayout
      navigation={NAVIGATION}
      // The phone bar: Chat, Tasks, Runs and Inbox (#1353); the rest is in the user menu.
      bottomNav={<ShellBottomNav navigation={PHONE_NAVIGATION} />}
      brand={<BrandLogo label={APP_NAME} />}
      appBar={
        <ShellAppBar
          navigation={NAVIGATION}
          brand={<BrandLogo label={APP_NAME} />}
          actions={<Slot components={sliceAppBarActions} />}
          userMenu={
            // The user menu (E63.3, #1496): only what is not reachable another way. No bottom-bar tab, and no row for a Settings card.
            <ShellUserMenu
              navigation={USER_MENU_NAVIGATION}
              items={(close) => sliceUserMenuItems.map((item, index) => <Fragment key={index}>{item(close)}</Fragment>)}
            />
          }
        />
      }
      banners={<Slot components={sliceBanners} />}
      overlays={
        <>
          <Slot components={sliceOverlays} />
          {/* The PWA install offer (Chrome and Edge fire beforeinstallprompt; it stays hidden once installed). */}
          <InstallPrompt appName={APP_NAME} icon={<BrandMark size={32} />} />
        </>
      }
    >
      {/* Slice pages are lazy: the shell stays mounted while one loads. */}
      {/* The one confirmation dialog every page's `useConfirm()` opens. */}
      <ConfirmProvider>
        <Suspense fallback={spinner}>
          <Outlet />
        </Suspense>
      </ConfirmProvider>
      {/* The one snackbar `toast()` fills ("Task created"); it outlives the page that raised it. */}
      <ToastHost />
    </ShellLayout>
  );
}

const shell = (
  <ShellProviders providers={SHELL_PROVIDERS}>
    <AppShell />
  </ShellProviders>
);

/** A slice's route behind the permission(s) its API route enforces. */
function guarded(route: SliceRoute): ReactElement {
  const { permission, element } = route;
  if (permission === undefined) return element;
  if (typeof permission === 'string') return <Gate permission={permission}>{element}</Gate>;
  return (
    <RequirePermission permissions={[...permission]} fallback={<Navigate to="/" replace />}>
      {element}
    </RequirePermission>
  );
}

/** The routes. Every settings page is reachable from a registry card (config/). */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/auth/callback" element={<AuthCallbackPage />} />
      {/* Where the OAuth server sends a person it cannot send back to the client: no sign-in, no API call. */}
      <Route path="/oauth/error" element={<OAuthErrorPage />} />
      {/* Slice routes that need no sign-in (the sharing slice's public link page). */}
      {slicePublicRoutes.map((route) => (
        <Route key={route.path} path={`/${route.path}`} element={<Suspense fallback={spinner}>{route.element}</Suspense>} />
      ))}
      <Route element={<RequireAuth loading={spinner} />}>
        {/* Device activation (`hexactra login`, the Android app): signed in, full
            screen, outside the shell. Without it the catch-all sent /activate home. Its
            API client comes from IdentityWebAdaptersProvider below (no shell here). */}
        <Route path="activate" element={<ActivateDevicePage />} />
        {/* OAuth consent (#459: ChatGPT, Claude): signed in, full screen, outside the shell, like /activate. */}
        <Route path="oauth/consent" element={<OAuthConsentPage slots={CONSENT_SLOTS} />} />
        <Route element={shell}>
          <Route index element={<HomeRoute />} />
          {/* The Overview page was removed (E63.2, #1495): Runs, Inbox and Chat show what it showed. Old links land on Runs. */}
          <Route path="overview" element={<Navigate to="/runs" replace />} />
          {/* My notes was removed (E63.1, #1494): old links land on Settings, where its card was. */}
          <Route path="notes" element={<Navigate to="/settings" replace />} />
          <Route path="tasks" element={<Gate permission="tasks:read"><TasksPage /></Gate>} />
          <Route path="tasks/new" element={<Gate permission="tasks:write"><TaskCreatePage /></Gate>} />
          {TASK_BUILDER_ENABLED && <Route path="tasks/builder/:id" element={<Gate permission="tasks:write"><TaskBuilderPage /></Gate>} />}
          <Route path="tasks/:id/edit" element={<Gate permission="tasks:write"><TaskEditPage /></Gate>} />
          <Route path="tasks/:taskId/improvements/:id" element={<Gate permission="tasks:read"><TaskImprovementPage /></Gate>} />
          <Route path="tasks/:id" element={<Gate permission="tasks:read"><TaskDetailPage /></Gate>} />
          {/* Chat (#486): the list, the new-chat screen and one thread are one page. */}
          <Route path="chat" element={<Gate permission="chat:read"><ChatPage /></Gate>} />
          <Route path="chat/new" element={<Gate permission="chat:write"><ChatPage /></Gate>} />
          <Route path="chat/:id" element={<Gate permission="chat:read"><ChatPage /></Gate>} />
          <Route path="inbox" element={<Gate permission="runs:read"><InboxPage /></Gate>} />
          <Route path="inbox/q/:id" element={<Gate permission="runs:read"><QuestionPage /></Gate>} />
          <Route path="runs" element={<Gate permission="runs:read"><RunsPage /></Gate>} />
          {/* Runs Analytics (E53.5, #1073): `runs:read` is what GET /api/runs/stats enforces; declared before runs/:id. */}
          <Route path="runs/analytics" element={<Gate permission="runs:read"><MyRunAnalyticsPage /></Gate>} />
          {/* Weekly review (E59.7, #1298): `runs:read` is what GET /api/runs/reviews enforces; declared before runs/:id. */}
          <Route path="runs/review" element={<Gate permission="runs:read"><RunReviewPage /></Gate>} />
          <Route path="runs/:id" element={<Gate permission="runs:read"><RunDetailPage /></Gate>} />
          <Route path="fleet" element={<Gate permission="fleet:read"><FleetPage /></Gate>} />
          <Route path="fleet/hosts/:id/desktop" element={<Gate permission="fleet:desktop"><DesktopPage /></Gate>} />
          <Route path="fleet/signin-queue" element={<Gate permission="fleet:desktop"><SigninQueuePage /></Gate>} />
          <Route path="settings" element={<Hub sections={USER_SETTINGS_SECTIONS} hubKey="user-settings-hub" title="Settings" subtitle="Manage your account preferences." />} />
          <Route path="settings/tokens" element={<UserTokensPage />} />
          {/* E63.7 (#1500): AI apps is the one place for the apps that hold an OAuth grant; the platform's
              Connected apps path sends a viewer who may open AI apps there, and still renders for anyone else. */}
          <Route path="settings/connected-apps" element={<RequirePermission permission="connected_apps:read" fallback={<ConnectedAppsPage />}><Navigate to="/settings/ai-apps" replace /></RequirePermission>} />
          <Route path="admin/settings" element={<Hub sections={ADMIN_SECTIONS} hubKey="admin-settings-hub" title="Administration" subtitle="Users, background jobs and the health of this deployment." />} />
          <Route path="admin/settings/users" element={<Gate permission="users:read"><UsersPage /></Gate>} />
          <Route path="admin/settings/oauth-clients" element={<Gate permission="oauth_clients:read"><OAuthClientsPage /></Gate>} />
          <Route path="admin/settings/organization" element={<Gate permission="org_members:read"><OrganizationPage /></Gate>} />
          <Route
            path="admin/settings/organizations"
            element={
              <Gate permission="organizations:read">
                <OrganizationsPage
                  renderActions={(organization, { refresh }) => <OffboardOrganizationButton organization={organization} onCompleted={refresh} />}
                />
              </Gate>
            }
          />
          <Route path="admin/settings/jobs" element={<Gate permission="jobs:read"><JobsPage /></Gate>} />
          <Route path="admin/settings/jobs/insights" element={<Gate permission="jobs:read"><JobInsightsPage /></Gate>} />
          <Route path="admin/settings/doctor" element={<Gate permission="system_settings:read"><DoctorPage /></Gate>} />
          <Route path="admin/settings/about" element={<Gate permission="system_settings:read"><AboutPage /></Gate>} />
          <Route path="admin/settings/fabric" element={<Gate permission="fabric_config:read"><FabricConnectionPage /></Gate>} />
          {WEBHOOKS_ENABLED && <Route path="settings/webhooks" element={<Gate permission="webhooks:read"><WebhooksPage scope="user" /></Gate>} />}
          {WEBHOOKS_ENABLED && <Route path="admin/settings/webhooks" element={<Gate permission="system_webhooks:read"><WebhooksPage scope="system" /></Gate>} />}
          {ALERTS_ENABLED && <Route path="admin/settings/alerts" element={<Gate permission="alerts:read"><AlertsPage /></Gate>} />}
          {/* Agent policies (#407): the user's policies and model tiers; the deployment's tiers, ceilings and prices. */}
          <Route path="settings/agent-policies" element={<Gate permission="agent_policies:read"><AgentPoliciesPage /></Gate>} />
          <Route path="settings/agent-policies/new" element={<Gate permission="agent_policies:write"><AgentPolicyEditorPage /></Gate>} />
          <Route path="settings/agent-policies/:id" element={<Gate permission="agent_policies:read"><AgentPolicyEditorPage /></Gate>} />
          <Route path="settings/agent-model-tiers" element={<Gate permission="agent_policies:read"><ModelTiersPage scope="user" /></Gate>} />
          <Route path="admin/settings/agent-model-tiers" element={<Gate permission="system_settings:read"><ModelTiersPage scope="deployment" /></Gate>} />
          <Route path="admin/settings/agent-ceilings" element={<Gate permission="system_settings:read"><AgentCeilingsPage /></Gate>} />
          <Route path="admin/settings/agent-pricing" element={<Gate permission="system_settings:read"><AgentPricingPage /></Gate>} />
          {/* AI usage and cost (#734): `usage:read` and `ai_config:read` are what GET /api/usage/report enforces for scope=me and scope=all. */}
          <Route path="settings/usage" element={<Gate permission="usage:read"><MyUsagePage /></Gate>} />
          {/* My model prices (#735): the user's own `agentPricing` in /user-settings. */}
          <Route path="settings/helper-models" element={<Gate permission="user_settings:read"><HelperModelsPage /></Gate>} />
          <Route path="settings/model-prices" element={<Gate permission="user_settings:read"><AgentPricingPage scope="user" /></Gate>} />
          <Route path="admin/settings/usage" element={<Gate permission="ai_config:read"><AdminUsagePage /></Gate>} />
          {/* Runs analytics for everyone (E53.5): `run_stats:read_all` is what GET /api/admin/runs/stats enforces. */}
          <Route path="admin/runs/analytics" element={<Gate permission="run_stats:read_all"><AdminRunAnalyticsPage /></Gate>} />
          {/* Benchmarks (E44.5, #743): `benchmarks:read` is what every GET /api/benchmarks route enforces; starting needs `benchmarks:run`, and so does the new page. */}
          <Route path="admin/settings/benchmarks" element={<Gate permission="benchmarks:read"><BenchmarksPage /></Gate>} />
          <Route path="admin/settings/benchmarks/new" element={<Gate permission="benchmarks:run"><BenchmarkNewPage /></Gate>} />
          <Route path="admin/settings/benchmarks/:id" element={<Gate permission="benchmarks:read"><BenchmarkPage /></Gate>} />
          <Route path="admin/settings/benchmarks/:id/compare/:baseline" element={<Gate permission="benchmarks:read"><BenchmarkComparePage /></Gate>} />
          {/* Memories (#551): `memories:read` is what /api/memories enforces; writes are gated in the page. */}
          <Route path="settings/memories" element={<Gate permission="memories:read"><MemoriesPage /></Gate>} />
          {/* Skills (#1008): `skills:read` is what /api/skills enforces; writes are gated in the page. */}
          <Route path="settings/skills" element={<Gate permission="skills:read"><SkillsPage /></Gate>} />
          <Route path="settings/run-history" element={<Gate permission="runs:delete"><RunHistorySettingsPage /></Gate>} />
          {/* Connected AI apps (#464): `connected_apps:read` is what /api/connected-apps enforces. */}
          <Route path="settings/ai-apps" element={<Gate permission="connected_apps:read"><AiAppsPage /></Gate>} />
          <Route path="settings/secrets" element={<Gate permission="secrets:read"><SecretsSettingsPage /></Gate>} />
          <Route path="secrets/*" element={<Gate permission="secrets:read"><SavedLoginsRoutes /></Gate>} />
          <Route path="settings/approvals" element={<Gate permission="approvals:read"><SavedApprovalsPage /></Gate>} />
          {/* Secrets (#593): `secrets:read` is what /api/secrets/status enforces; writes are gated in the page. */}
          <Route path="settings/secrets" element={<Gate permission="secrets:read"><SecretsSettingsPage /></Gate>} />
          <Route path="admin/settings/secrets" element={<Gate permission="system_settings:read"><AdminSecretsPage /></Gate>} />
          {/* Connections (E39.2): `connections:read` is what /api/connections enforces; writes are gated in the page. The admin page reads the deployment's apps only. */}
          <Route path="settings/connections" element={<Gate permission="connections:read"><ConnectionsPage /></Gate>} />
          <Route path="admin/settings/connections" element={<Gate permission="system_settings:read"><AdminConnectionsPage /></Gate>} />
          {/* E50.14: web search is a section of Accounts and tools; the old address still lands there. */}
          <Route path="settings/web-search" element={<Navigate to="/settings/connections#web-search" replace />} />
          <Route path="admin/settings/web-search" element={<Gate permission="system_settings:read"><AdminWebSearchPage /></Gate>} />
          <Route path="admin/settings/voice" element={<Gate permission="system_settings:read"><AdminVoicePage /></Gate>} />
          <Route path="settings/ai-apps/connect" element={<Gate permission="connected_apps:read"><ConnectAiAppPage /></Gate>} />
          <Route path="settings/ai-apps/:clientId" element={<Gate permission="connected_apps:read"><AiAppDetailPage /></Gate>} />
          <Route path="admin/settings/ai-app-limits" element={<Gate permission="system_settings:read"><AiAppCeilingsPage /></Gate>} />
          <Route path="admin/settings/run-history" element={<Gate permission="system_settings:read"><RunRetentionCeilingPage /></Gate>} />
          <Route path="admin/settings/run-recordings" element={<Gate permission="system_settings:read"><RecordingRetentionPage /></Gate>} />
          {/* Agent files (E57.5, #1138): `files:read` is what GET /api/files and /api/files/usage enforce; add, download and delete are gated in the page. */}
          <Route path="files" element={<Gate permission="files:read"><FilesPage /></Gate>} />
          <Route path="admin/settings/agent-files" element={<Gate permission="system_settings:read"><AgentFilesSettingsPage /></Gate>} />
          <Route path="admin/settings/skills" element={<Gate permission="system_settings:read"><SkillsAdminPage /></Gate>} />
          <Route path="admin/settings/request-history" element={<Gate permission="system_settings:read"><RequestHistorySettingsPage /></Gate>} />
          {/* The Knowledge Graph (E46.20): `kgraph:read` is what /api/kgraph/* enforces (writes are gated in the pages); `kgraph:admin` what /api/admin/kgraph/settings enforces. */}
          <Route path="kgraph" element={<Gate permission="kgraph:read"><KgraphPage /></Gate>} />
          <Route path="kgraph/procedures/:id" element={<Gate permission="kgraph:read"><KgraphProcedurePage /></Gate>} />
          <Route path="settings/kgraph" element={<Gate permission="kgraph:read"><KgraphSettingsPage /></Gate>} />
          <Route path="admin/settings/kgraph" element={<Gate permission="kgraph:admin"><KgraphAdminPage /></Gate>} />
          {/* The decision model (E62.15): `system_settings:read` is what GET /api/admin/decision-model enforces (writes need `system_settings:write`, checked in the page); `user_settings:read` what GET /api/me/decision-model enforces. */}
          <Route path="admin/settings/decision-model" element={<Gate permission="system_settings:read"><DecisionModelAdminPage /></Gate>} />
          <Route path="settings/decision-model" element={<Gate permission="user_settings:read"><DecisionModelSettingsPage /></Gate>} />
          {/* A comparison's Compare page (E62.13, #1408): `runs:read` is what GET /api/decision-model/comparisons/:id/report enforces. */}
          <Route path="decision-model/comparisons/:id" element={<Gate permission="runs:read"><ComparisonPage /></Gate>} />
          <Route path="settings/danger-zone" element={<UserDangerZonePage />} />
          <Route path="admin/settings/factory-reset" element={<Gate permission={factoryResetSettingsPage.card.permission!}><FactoryResetPage /></Gate>} />
          {/* The enabled optional slices' pages (packages/shared/slices.json; src/slices/). */}
          {sliceRoutes.map((route) => (
            <Route key={route.path} path={route.path} element={guarded(route)} />
          ))}
        </Route>
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

/** Both hubs are one packaged component bound to a registry (the Settings UI Pattern). */
function Hub(props: Omit<SettingsHubProps, 'hasPermission' | 'features'>) {
  const { hasPermission } = usePermissions();
  return <SettingsHub {...props} features={useSettingsFeatures()} hasPermission={hasPermission} />;
}

/**
 * The identity pages' API client. Given to IdentityWebAdaptersProvider at the
 * root, so a page outside the shell (/activate) has it too: inside the shell the
 * platform host would provide it, outside it the page threw "no identity client".
 */
const identityApi = createIdentityApi(platformApi);
/** The OAuth pages' client, for the same reason (the consent page renders outside the shell). */
const oauthApi = createOAuthServerApi(platformApi);

export default function App() {
  return (
    <AuthProvider client={api} onBeforeLogout={beforeLogout}>
      {/* Every packaged time renders in the signed-in user's profile time zone (cleared on sign-out). */}
      <UserTimeZoneSync api={platformApi} />
      <IdentityWebAdaptersProvider adapters={{ appName: APP_NAME, api: identityApi, oauthApi }}>
        <AppRoutes />
      </IdentityWebAdaptersProvider>
    </AuthProvider>
  );
}
