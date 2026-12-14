// The app's credential purposes: what the credential stores accept beyond the
// platform's (storage, email, notifications and AI contribute theirs). A
// purpose is the cipher's sub-key domain, so it is PERMANENT once a row exists:
// add one, never rename one. Registered by `slices/register.ts` before
// bootstrap; the stores refuse a write to an unregistered purpose.
import type { CredentialPurposeDef } from '@marinoscar/platform-api/credentials';

import { CONNECTION_SYSTEM_CREDENTIAL_PURPOSES } from '../../connections/connections.credentials';
import { FABRIC_CREDENTIAL_PURPOSE } from '../../fabric/fabric.credentials';
import { SECRETS_VAULT_CLIENT_SYSTEM_PURPOSE } from '../../secrets/secrets.credentials';
import { SERVICE_CREDENTIAL_SYSTEM_PURPOSE } from '../../service-credentials/service-credentials.credentials';

/** Every purpose this app adds. Append here. */
export const APP_CREDENTIAL_PURPOSES: readonly CredentialPurposeDef[] = [FABRIC_CREDENTIAL_PURPOSE, SECRETS_VAULT_CLIENT_SYSTEM_PURPOSE, ...CONNECTION_SYSTEM_CREDENTIAL_PURPOSES, SERVICE_CREDENTIAL_SYSTEM_PURPOSE];
