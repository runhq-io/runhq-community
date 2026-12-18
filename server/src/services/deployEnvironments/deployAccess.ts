/**
 * Who may change a project's deploy settings — `manage_project`, the
 * permission `PATCH /tanks/:id` checks — asked about a person who is not the
 * one calling: a job's STARTER. A job's coder changes an environment
 * (`runhq deploy env update`, http/routes/jobDeploy.ts) only when the person who
 * started the job may; the coder's own word is never asked.
 *
 * The ladder is the one every automation that acts as a person uses (server.ts
 * AutoFixTestsService.mayAct, wireUnattendedActions.permits): the workspace owner
 * may, a server with no auth gates nothing, otherwise the person's roles decide.
 */
import type { PermissionFlag, ServerRole } from '@runhq/server-protocol';

/** The permission that manages deploy settings. */
export const DEPLOY_SETTINGS_PERMISSION: PermissionFlag = 'manage_project';
/** Its name on Settings › Roles (client RoleManagement.tsx). */
export const DEPLOY_SETTINGS_PERMISSION_LABEL = 'Manage Projects';

export interface DeployAccess {
  /** Whether `userId` may change the project's deploy settings. */
  mayManage(userId: string): boolean;
  /** The members a role gives it (directly, or through Administrator), by name; the owner is not listed (not known here). */
  holders(): string[];
  /** A member's display name, or null when the directory does not know them. */
  nameOf(userId: string): string | null;
}

export function createDeployAccess(deps: {
  serverId: string;
  authModeNone: boolean;
  isOwnerOf: (userId: string) => boolean;
  roleService: {
    hasServerPermission(serverId: string, userId: string, permission: PermissionFlag): boolean;
    listRoles(serverId: string): ServerRole[];
    getUsersWithRole(roleId: string): string[];
  };
  nameOf: (userId: string) => string | null;
}): DeployAccess {
  return {
    mayManage: (userId) =>
      deps.authModeNone
      || deps.isOwnerOf(userId)
      || deps.roleService.hasServerPermission(deps.serverId, userId, DEPLOY_SETTINGS_PERMISSION),
    holders: () => {
      const users = new Set<string>();
      for (const role of deps.roleService.listRoles(deps.serverId)) {
        // @everyone holds no assignments: if it grants the permission, everyone has it, the starter included.
        if (role.isEveryone) continue;
        if (role.permissions[DEPLOY_SETTINGS_PERMISSION] !== true && role.permissions.administrator !== true) continue;
        for (const userId of deps.roleService.getUsersWithRole(role.id)) users.add(userId);
      }
      return [...users].map((u) => deps.nameOf(u) ?? u).sort((a, b) => a.localeCompare(b));
    },
    nameOf: deps.nameOf,
  };
}
