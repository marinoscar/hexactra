/**
 * Agent files (E57.4, #1137). The exact strings the routes enforce and the clients declare. A user only ever sees their own
 * files. Four permissions, so that a hosted AI app's scope (`files:manage`: list and delete) carries neither the one that
 * mints a download link nor the one that adds a file: file bytes never leave through MCP (epic #1133, owner decision 8).
 */
export const AGENT_FILES_PERMISSIONS = {
  FILES_READ: { id: 'files:read', description: 'See the files your agent holds: names, sizes, where they came from and when they are deleted', scope: 'org', defaultGrants: ['contributor', 'viewer', 'org_admin'] },
  FILES_DOWNLOAD: { id: 'files:download', description: 'Download the files your agent holds', scope: 'org', defaultGrants: ['contributor', 'viewer', 'org_admin'] },
  FILES_WRITE: { id: 'files:write', description: 'Give your agent a file of your own', scope: 'org', defaultGrants: ['contributor', 'org_admin'] },
  FILES_DELETE: { id: 'files:delete', description: 'Delete the files your agent holds', scope: 'org', defaultGrants: ['contributor', 'org_admin'] },
} as const;
