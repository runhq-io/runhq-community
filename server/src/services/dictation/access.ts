import type { Config } from '../../config.js';
import type { RoleService } from '../RoleService.js';

/**
 * Who may dictate on the coders' speech engines: whoever may use the coders —
 * the server-level `interact_agent` (or administrator; the owner always).
 * Those engines run on the workspace's coder sign-ins, the same accounts a
 * coder chat spends, so they are offered to the same people. Everyone else
 * still dictates, on the browser's recognizer.
 */
export function mayDictateWithCoders(
  config: Pick<Config, 'authMode' | 'serverId'>,
  roleService: Pick<RoleService, 'resolveAgentPermissions'>,
  user: { userId?: string | null; isOwner?: boolean },
): boolean {
  if (config.authMode === 'none') return true;
  if (!user.userId) return false;
  const perms = roleService.resolveAgentPermissions(config.serverId, user.userId, '', undefined, user.isOwner ?? false);
  return perms.interact_agent === true || perms.administrator === true;
}
