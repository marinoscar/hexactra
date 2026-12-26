// An Entra administrator's approval of the deployment's app for their organization (E39.14, #1638).
import { DEFAULT_RETURN_TO } from './connections.constants';

/**
 * The `state` of the approval address, and the page the administrator comes back to: the console's admin page, or (the link was sent to
 * them) the default one. It is no secret and starts no flow: the return only shows a message.
 */
export const APPROVAL_STATES = { admin: '/admin/settings/connections', org: DEFAULT_RETURN_TO } as const;
export const isApprovalState = (state: string): state is keyof typeof APPROVAL_STATES => Object.hasOwn(APPROVAL_STATES, state);
