// =============================================================================
// The user-data slice, configured for this app (issue #880)
// =============================================================================
//
// `UserDataModule.forRoot()` of `@marinoscar/platform-api/user-data`: the
// per-user deletion (`/api/user-data/*`), the admin factory reset and
// organization offboarding, with their Danger Zone pages on the web side. The
// manifest (./user-data.manifest.ts) is the app's whole contribution; the
// purge planner orders deletes from the composed Prisma schema folder
// (`prisma/schema/`, shipped in the api image), found by the slice itself. The
// deployment and tenancy modes come from the host core and identity. The one
// port bound here is the bypass client (./user-data-host.module.ts).
//
// The enabled slices add their parts through `ApiSlice.userData()`: sharing's
// last-admin rule runs before a user row is deleted, and the database backup
// slice keeps its jobs through a factory reset (backups are its undo).
// =============================================================================

import { UserDataModule, composedSchemaDatamodel } from '@marinoscar/platform-api/user-data';

import { agentFilesRemovalHook } from '../../agent-files/agent-files-retention.jobs';
import { ENABLED } from '../slices/manifest';
import './user-data.manifest';
import { UserDataHostModule } from './user-data-host.module';

const sliceParts = ENABLED.map((slice) => slice.userData?.() ?? {});

export const userDataModule = UserDataModule.forRoot({
  imports: [UserDataHostModule],
  datamodel: composedSchemaDatamodel(__dirname),
  // A removed user's agent file objects go at once (E57.3, #1136); the rows go with the user-owned data registry.
  userRemovalHooks: [...sliceParts.flatMap((part) => part.userRemovalHooks ?? []), agentFilesRemovalHook],
  factoryReset: { keepJobsReferencedBy: sliceParts.flatMap((part) => part.keepJobsReferencedBy ?? []) },
});
