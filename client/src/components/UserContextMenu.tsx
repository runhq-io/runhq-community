/**
 * UserContextMenu - Discord-style right-click context menu for users
 *
 * Shared component used by:
 * - ChatWithMembers (member sidebar in chat)
 * - MemberSidebar (standalone member sidebar)
 * - ChatPanel (right-click on usernames/avatars in chat messages)
 */

import React, { useState, useEffect, useMemo } from 'react';
import { ChevronRight, Check, UserX, ShieldBan } from 'lucide-react';
import { useRoleStore } from '@runhq/ui';
import { useConnectionStore, useIsAdmin } from '@runhq/ui';
import { useAuthStore } from '@runhq/ui';
import { BanModal } from './BanModal';

export interface ContextMenuTarget {
  x: number;
  y: number;
  userId: string;
  userName: string;
  memberRole: string; // 'owner' | 'member' | 'guest'
}

interface UserContextMenuProps {
  target: ContextMenuTarget;
  onClose: () => void;
  serverMembers: Array<{ user: { id: string }; role: string }>;
}

export const UserContextMenu: React.FC<UserContextMenuProps> = ({ target, onClose, serverMembers }) => {
  const [showRolesSubmenu, setShowRolesSubmenu] = useState(false);
  const [showBanModal, setShowBanModal] = useState(false);
  const isAdmin = useIsAdmin();
  const currentUser = useAuthStore((s) => s.user);
  const wsId = useConnectionStore((s) => s.serverId);
  const wsUserId = useConnectionStore((s) => s.wsUserId);

  const roles = useRoleStore((s) => s.roles);
  const userRoleMap = useRoleStore((s) => s.userRoleMap);
  const assignRole = useRoleStore((s) => s.assignRole);
  const unassignRole = useRoleStore((s) => s.unassignRole);
  const fetchRoles = useRoleStore((s) => s.fetchRoles);
  const assignableRoles = useMemo(() => roles.filter((r) => !r.isEveryone), [roles]);

  // Close on Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);

  // Permission checks — compare against both cloud user ID and WS user ID
  // (member list entries may use either depending on source)
  const myIds = new Set([currentUser?.id, wsUserId].filter(Boolean) as string[]);
  const currentMember = serverMembers.find((m) => myIds.has(m.user.id)) || null;
  const isOwner = currentMember?.role === 'owner';
  const isOwnerOrAdmin = isOwner || isAdmin;
  const isSelf = myIds.has(target.userId);
  const canKick = isOwnerOrAdmin && !isSelf && target.memberRole !== 'owner';
  const canManage = isOwnerOrAdmin && target.memberRole !== 'owner' && !isSelf;

  const hasRolesSection = canManage && assignableRoles.length > 0;
  const hasActions = hasRolesSection || canKick;

  // Don't render if no actions available
  if (!hasActions) return null;

  const targetUserRoleIds = userRoleMap.get(target.userId) || [];

  // Smart positioning
  const menuWidth = 200;
  const submenuWidth = 200;
  let menuX = target.x;
  let menuY = target.y;
  if (menuX + menuWidth > window.innerWidth) menuX = window.innerWidth - menuWidth - 8;
  const submenuRight = menuX + menuWidth + submenuWidth > window.innerWidth;

  const menuItemCount = (hasRolesSection ? 1 : 0) + (canKick ? 2 : 0);
  const menuHeight = 40 + menuItemCount * 36 + (canKick && hasRolesSection ? 1 : 0);
  if (menuY + menuHeight > window.innerHeight) menuY = window.innerHeight - menuHeight - 8;

  return (
    <>
      <div className="fixed inset-0 z-[60]" onClick={onClose} />
      <div
        className="fixed bg-slate-700 rounded-lg shadow-lg overflow-visible border border-slate-600 z-[70] min-w-[180px]"
        style={{ left: menuX, top: menuY }}
      >
        {/* User name header */}
        <div className="px-3 py-2 border-b border-slate-600">
          <span className="text-sm font-medium text-white">{target.userName}</span>
        </div>

        {/* Roles submenu */}
        {hasRolesSection && (
          <div
            className="relative"
            onMouseEnter={() => setShowRolesSubmenu(true)}
            onMouseLeave={() => setShowRolesSubmenu(false)}
          >
            <button className="w-full flex items-center justify-between px-3 py-2 text-slate-300 hover:bg-slate-600 text-sm">
              <span>Roles</span>
              <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
            </button>

            {showRolesSubmenu && (
              <div
                className="absolute top-0 bg-slate-700 rounded-lg shadow-lg border border-slate-600 min-w-[180px] max-h-[300px] overflow-y-auto"
                style={submenuRight ? { right: '100%', marginRight: 4 } : { left: '100%', marginLeft: 4 }}
              >
                {assignableRoles.map((role) => {
                  const hasRole = targetUserRoleIds.includes(role.id);
                  return (
                    <button
                      key={role.id}
                      onClick={async () => {
                        if (hasRole) {
                          await unassignRole(target.userId, role.id);
                        } else {
                          await assignRole(target.userId, role.id);
                        }
                        await fetchRoles();
                      }}
                      className="w-full flex items-center gap-2 px-3 py-2 text-slate-300 hover:bg-slate-600 text-sm"
                    >
                      <div className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: role.color || '#94a3b8' }} />
                      <span className="flex-1 text-left truncate">{role.name}</span>
                      {hasRole && <Check className="w-3.5 h-3.5 text-green-400 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Kick & Ban */}
        {canKick && (
          <>
            {hasRolesSection && <div className="border-t border-slate-600" />}
            <button
              onClick={() => {
                onClose();
                if (!wsId) return;
                if (!confirm(`Kick ${target.userName}? They will be removed from the server.`)) return;
                window.server?.cloud?.removeServerMember(wsId, target.userId);
              }}
              className="w-full flex items-center gap-2 px-3 py-2 text-red-400 hover:bg-slate-600 text-sm"
            >
              <UserX className="w-3.5 h-3.5" />
              <span>Kick {target.userName.split(' ')[0]}</span>
            </button>
            <button
              onClick={() => {
                if (!wsId) return;
                setShowBanModal(true);
              }}
              className="w-full flex items-center gap-2 px-3 py-2 text-red-400 hover:bg-slate-600 text-sm"
            >
              <ShieldBan className="w-3.5 h-3.5" />
              <span>Ban {target.userName.split(' ')[0]}</span>
            </button>
          </>
        )}
      </div>

      {showBanModal && wsId && (
        <BanModal
          userName={target.userName}
          onConfirm={(reason, deleteHours) => {
            setShowBanModal(false);
            onClose();
            window.server?.cloud?.banServerMember(wsId, target.userId, reason || undefined, deleteHours || undefined);
          }}
          onCancel={() => {
            setShowBanModal(false);
            onClose();
          }}
        />
      )}
    </>
  );
};

/**
 * Hook to check if the current user can see context menu actions for a given member.
 * Use this to skip showing the menu when there are no actions.
 */
export function useCanShowContextMenu() {
  const isAdmin = useIsAdmin();
  const currentUser = useAuthStore((s) => s.user);
  const wsUserId = useConnectionStore((s) => s.wsUserId);
  const roles = useRoleStore((s) => s.roles);
  const assignableRoles = useMemo(() => roles.filter((r) => !r.isEveryone), [roles]);

  return (userId: string, memberRole: string, serverMembers: Array<{ user: { id: string }; role: string }>) => {
    const myIds = new Set([currentUser?.id, wsUserId].filter(Boolean) as string[]);
    const currentMember = serverMembers.find((m) => myIds.has(m.user.id)) || null;
    const isOwner = currentMember?.role === 'owner';
    const isOwnerOrAdmin = isOwner || isAdmin;
    const isSelf = myIds.has(userId);
    const canKick = isOwnerOrAdmin && !isSelf && memberRole !== 'owner';
    const canManage = isOwnerOrAdmin && memberRole !== 'owner' && !isSelf;
    return (canManage && assignableRoles.length > 0) || canKick;
  };
}
