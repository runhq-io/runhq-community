/**
 * Workspace guards: the same checks the workspace routes make, through the
 * same RoleService-backed reads (`hasServerPermission`, `hasChannelPermission`).
 */
import type { PermissionFlag } from '@runhq/server-protocol';
import type { ToolContext } from '../modules/types.js';
import type { Guard } from './types.js';

export function serverPermission(flag: PermissionFlag): Guard {
  return {
    name: `serverPermission(${flag})`,
    dependsOnInput: false,
    check: (ctx) => (ctx.reads.hasServerPermission(ctx.caller, flag) ? null : { code: 'forbidden', message: `This needs the ${flag} permission.` }),
  };
}

/** The chat a call is about: the one it names, else the one the turn is running in. */
export function chatIdOf(input: Record<string, unknown>, ctx: ToolContext): string | null {
  const named = typeof input.channelId === 'string' && input.channelId.trim().length > 0 ? input.channelId.trim() : null;
  return named ?? ctx.channelId ?? null;
}

/** The chat exists and the caller holds `flag` on it. A call with no chat at all is refused, never read as "all chats". */
export function chatAccess(flag: PermissionFlag): Guard {
  return {
    name: `chatAccess(${flag})`,
    dependsOnInput: true,
    check: (ctx, input) => {
      const id = chatIdOf(input, ctx);
      if (!id) return { code: 'invalid_input', message: 'This turn is not running in a chat, so pass `channelId` (list_chats gives the ids).' };
      if (!ctx.reads.getChannel(id)) return { code: 'not_found', message: 'No such chat.' };
      if (!ctx.reads.hasChannelPermission(ctx.caller, id, flag)) return { code: 'forbidden', message: 'You cannot view this chat.' };
      return null;
    },
  };
}
