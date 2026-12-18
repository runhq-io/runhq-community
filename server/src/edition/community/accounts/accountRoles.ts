/**
 * A local account's role, as the accounts screen shows it: `owner` (the
 * account flag), else `admin` when the server's roles give the account the
 * administrator permission (RoleService: the same assignment the roles screen
 * edits), else `member`.
 */
import type { RoleService } from '../../../services/RoleService.js';
import type { LocalAccountRow } from './accountStore.js';

export type LocalRole = 'owner' | 'admin' | 'member';

export const ADMIN_ROLE_NAME = 'Admin';

export function accountRole(roles: RoleService, serverId: string, account: LocalAccountRow): LocalRole {
  if (account.isOwner) return 'owner';
  return roles.computeAdminSet(serverId).has(account.id) ? 'admin' : 'member';
}

/** The server role "admin" means on the accounts screen: an administrator role named Admin, made when first needed. */
function ensureAdminRole(roles: RoleService, serverId: string): string {
  const existing = roles.listRoles(serverId).find((r) => !r.isEveryone && r.name === ADMIN_ROLE_NAME && r.permissions.administrator === true);
  if (existing) return existing.id;
  return roles.createRole(serverId, { name: ADMIN_ROLE_NAME, permissions: { administrator: true } }).id;
}

/**
 * Make `userId` an admin (the Admin role) or a member (no role with the
 * administrator permission at all, whichever granted it).
 */
export function setAccountAdmin(roles: RoleService, serverId: string, userId: string, admin: boolean): void {
  if (admin) {
    roles.assignRole(serverId, userId, ensureAdminRole(roles, serverId));
    return;
  }
  for (const role of roles.getUserRoles(serverId, userId)) {
    if (role.permissions.administrator === true) roles.unassignRole(serverId, userId, role.id);
  }
}
