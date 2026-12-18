/**
 * MembersTable - Members table with right-click context menu (same pattern as chat member list)
 */

import React, { useState, useMemo, useEffect } from 'react';
import { Search, UserPlus, ChevronRight, X, Users, ShieldBan, Check, ShieldOff, UserX, Crown, MoreVertical, Mail, KeyRound } from 'lucide-react';
import type { ServerRole } from '@runhq/server-protocol';
import { useRoleStore, useAppStore } from '@runhq/ui';
import { SubTabs } from './users/crmControls';

interface ProjectMember {
  user: {
    id: string;
    email: string | null;
    name: string | null;
    avatarUrl: string | null;
    /** Has two-factor sign-in on — only then can it be reset. */
    mfaEnabled?: boolean;
  };
  role: 'owner' | 'member';
}

interface BannedUser {
  id: string;
  userId: string;
  userName: string | null;
  userEmail: string | null;
  reason: string | null;
  bannedById: string | null;
  createdAt: string;
}

/** An email invite not yet accepted. The person may not have an account yet. */
interface SentInvite {
  email: string;
  expiresAt: string;
}

type Tab = 'members' | 'bans';

/** Who the open menu acts on: a member (by user id) or an invite (by email). */
type MenuTarget =
  | { kind: 'member'; userId: string; userName: string; memberRole: string; email: string | null; mfaEnabled: boolean }
  | { kind: 'invite'; email: string };

function inviteStatus(expiresAt: string): { text: string; expired: boolean } {
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return { text: 'Invite expired', expired: true };
  const days = Math.floor(ms / 86_400_000);
  if (days > 0) return { text: `Invited · expires in ${days} day${days === 1 ? '' : 's'}`, expired: false };
  const hours = Math.max(1, Math.floor(ms / 3_600_000));
  return { text: `Invited · expires in ${hours} hour${hours === 1 ? '' : 's'}`, expired: false };
}

function RoleBadge({ role }: { role: ServerRole }) {
  return (
    <span
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium"
      style={{
        backgroundColor: `${role.color || '#94a3b8'}20`,
        color: role.color || '#94a3b8',
      }}
    >
      <div className="w-2 h-2 rounded-full" style={{ backgroundColor: role.color || '#94a3b8' }} />
      {role.name}
    </span>
  );
}

// One quiet tone: an initial is identity enough; colour here was decoration.
const AVATAR_COLORS = ['bg-slate-700'];

function getUserColor(userId: string) {
  const colorIndex = userId.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) % AVATAR_COLORS.length;
  return AVATAR_COLORS[colorIndex];
}

const PAGE_SIZE = 50;

interface MembersTableProps {
  members: ProjectMember[];
  currentUserId: string | null;
  isOwnerOrAdmin: boolean;
  isLocalDev: boolean;
  currentUser: { id: string; email: string; name: string; picture?: string } | null;
  loading: boolean;
  onRemoveMember: (userId: string, memberName: string) => void;
  onBanMember?: (userId: string, memberName: string) => void;
  onResetTwoFactor?: (userId: string, memberName: string) => void;
  onInviteClick: () => void;
  serverId?: string;
}

export const MembersTable: React.FC<MembersTableProps> = ({
  members,
  currentUserId,
  isOwnerOrAdmin,
  isLocalDev,
  currentUser,
  loading,
  onRemoveMember,
  onBanMember,
  onResetTwoFactor,
  onInviteClick,
  serverId,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [displayCount, setDisplayCount] = useState(PAGE_SIZE);
  const [activeTab, setActiveTab] = useState<Tab>('members');
  const [bans, setBans] = useState<BannedUser[]>([]);
  const [bansLoading, setBansLoading] = useState(false);
  const [invites, setInvites] = useState<SentInvite[]>([]);

  // Context menu state (same pattern as ChatChannelView)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; target: MenuTarget } | null>(null);
  const [showRolesSubmenu, setShowRolesSubmenu] = useState(false);

  // Custom roles from role store
  const roles = useRoleStore((s) => s.roles);
  const userRoleMap = useRoleStore((s) => s.userRoleMap);
  const assignRole = useRoleStore((s) => s.assignRole);
  const unassignRole = useRoleStore((s) => s.unassignRole);
  const fetchRoles = useRoleStore((s) => s.fetchRoles);
  const pendingGrants = useRoleStore((s) => s.pendingGrants);
  const fetchPendingGrants = useRoleStore((s) => s.fetchPendingGrants);
  const grantPendingRole = useRoleStore((s) => s.grantPendingRole);
  const revokePendingRole = useRoleStore((s) => s.revokePendingRole);
  const clearPendingRoles = useRoleStore((s) => s.clearPendingRoles);
  const assignableRoles = useMemo(() => roles.filter((r) => !r.isEveryone), [roles]);

  // Roles an admin gave this email while it was only invited. They become the
  // person's own roles the first time they sign in to the workspace; until
  // then they show beside the invite — or beside a member who joined but has
  // not opened the workspace yet.
  const pendingRoleIdsFor = (email: string | null | undefined): string[] =>
    (email && pendingGrants?.get(email.trim().toLowerCase())) || [];

  // Pending invites + the roles waiting on them: admins only (both hold
  // invitees' emails). Reloaded when the invite dialog closes, since that is
  // where invites are sent and cancelled too.
  const inviteModalOpen = useAppStore((s) => s.showInviteModal);
  useEffect(() => {
    if (!serverId || !isOwnerOrAdmin || inviteModalOpen) return;
    void loadInvites();
    if (window.server?.roles?.listPendingGrants) void fetchPendingGrants();
  }, [serverId, isOwnerOrAdmin, inviteModalOpen]);

  // Close context menu on Escape
  useEffect(() => {
    if (!contextMenu) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [contextMenu]);

  // Load bans when switching to bans tab
  useEffect(() => {
    if (activeTab === 'bans' && serverId && isOwnerOrAdmin) {
      loadBans();
    }
  }, [activeTab, serverId]);

  const loadBans = async () => {
    if (!serverId) return;
    setBansLoading(true);
    try {
      const result = await window.server?.cloud?.getServerBans(serverId);
      if (result?.success && result.bans) {
        setBans(result.bans);
      }
    } catch (err) {
      console.error('Failed to load bans:', err);
    } finally {
      setBansLoading(false);
    }
  };

  const loadInvites = async () => {
    if (!serverId) return;
    try {
      const result = await window.server?.cloud?.getSentInvites?.(serverId);
      if (result?.success) setInvites(result.invites);
    } catch (err) {
      console.error('Failed to load invites:', err);
    }
  };

  const handleCancelInvite = async (email: string) => {
    if (!serverId) return;
    if (!confirm(`Cancel the invite to ${email}? Roles you gave them will be removed too.`)) return;
    try {
      const result = await window.server?.cloud?.cancelInvite(serverId, email);
      if (!result?.success) {
        console.error('Failed to cancel invite:', result?.error);
        return;
      }
      setInvites((prev) => prev.filter((i) => i.email !== email));
      await clearPendingRoles(email);
    } catch (err) {
      console.error('Failed to cancel invite:', err);
    }
  };

  const handleUnban = async (userId: string, userName: string) => {
    if (!serverId) return;
    if (!confirm(`Unban ${userName}? They will be able to rejoin the server.`)) return;
    try {
      const result = await window.server?.cloud?.unbanServerMember(serverId, userId);
      if (result?.success) {
        setBans((prev) => prev.filter((b) => b.userId !== userId));
      }
    } catch (err) {
      console.error('Failed to unban:', err);
    }
  };

  // For local dev, inject current user as owner if no cloud members
  const displayMembers = useMemo(() => {
    if (members.length > 0) return members;
    if (isLocalDev && currentUser) {
      return [{
        user: {
          id: currentUser.id,
          email: currentUser.email,
          name: currentUser.name,
          avatarUrl: currentUser.picture || null,
        },
        role: 'owner' as const,
      }];
    }
    return [];
  }, [members, isLocalDev, currentUser]);

  // Filter + sort
  const filteredMembers = useMemo(() => {
    let result = displayMembers;

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      result = result.filter(m =>
        (m.user.name?.toLowerCase().includes(q)) ||
        (m.user.email?.toLowerCase().includes(q))
      );
    }

    result = [...result].sort((a, b) => (a.user.name || '').localeCompare(b.user.name || ''));

    return result;
  }, [displayMembers, searchQuery]);

  const visibleMembers = filteredMembers.slice(0, displayCount);
  const hasMore = filteredMembers.length > displayCount;

  // Invites whose email already belongs to a member are not listed: that
  // person joined another way (an invite link) and the email invite simply
  // went unused — they are already in the table as a member.
  const memberEmails = useMemo(
    () => new Set(displayMembers.map((m) => m.user.email?.toLowerCase()).filter(Boolean)),
    [displayMembers],
  );
  const openInvites = useMemo(
    () => invites
      .filter((i) => !memberEmails.has(i.email.toLowerCase()))
      .sort((a, b) => a.email.localeCompare(b.email)),
    [invites, memberEmails],
  );
  const filteredInvites = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return q ? openInvites.filter((i) => i.email.toLowerCase().includes(q)) : openInvites;
  }, [openInvites, searchQuery]);


  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-16">
        <div className="w-8 h-8 border-2 border-slate-600 border-t-slate-300 rounded-full animate-spin mb-3" />
        <p className="text-slate-400 text-sm">Loading members...</p>
      </div>
    );
  }

  // Context menu permission checks — used both for pre-check and rendering
  const getPermissionsForMember = (userId: string, memberRole: string) => {
    const currentMember = currentUser ? displayMembers.find((m) => m.user.id === currentUser.id) : null;
    const isOwner = currentMember?.role === 'owner';
    const isSelf = currentUser?.id === userId;
    const canKick = isOwnerOrAdmin && !isSelf && memberRole !== 'owner';
    const canManage = isOwnerOrAdmin && memberRole !== 'owner' && !isSelf;
    return { canManage, canKick, isOwner };
  };

  // What the menu may offer for a target. An invite's roles are granted ahead
  // of time; cancelling it is the invite's counterpart of a kick.
  const getMenuPermissions = (target: MenuTarget) => {
    if (target.kind === 'invite') {
      return { canManage: isOwnerOrAdmin, canKick: false, canCancelInvite: isOwnerOrAdmin, canResetTwoFactor: false };
    }
    const { canManage, canKick } = getPermissionsForMember(target.userId, target.memberRole);
    // Same people as a kick, and only when there is a 2FA to reset.
    const canResetTwoFactor = canKick && target.mfaEnabled && !!onResetTwoFactor;
    return { canManage, canKick, canCancelInvite: false, canResetTwoFactor };
  };

  // Whether a row has any actionable menu items (roles, kick, cancel invite).
  // Drives both the visible "⋯" button and the right-click pre-check.
  const targetHasActions = (target: MenuTarget) => {
    const { canManage, canKick, canCancelInvite, canResetTwoFactor } = getMenuPermissions(target);
    return (canManage && assignableRoles.length > 0) || canKick || canCancelInvite || canResetTwoFactor;
  };

  // Open the same context menu from the visible "⋯" button, anchored just below
  // it and right-aligned so it doesn't run off-screen. Positioning is then
  // clamped to the viewport by the menu renderer (menuX/menuY).
  const openMenuFromButton = (e: React.MouseEvent<HTMLButtonElement>, target: MenuTarget) => {
    e.stopPropagation();
    if (!targetHasActions(target)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    setContextMenu({ x: Math.max(8, rect.right - 200), y: rect.bottom + 4, target });
    setShowRolesSubmenu(false);
  };

  const openMenuAtPointer = (e: React.MouseEvent, target: MenuTarget) => {
    e.preventDefault();
    // Pre-check: don't show menu if there are no actions
    if (!targetHasActions(target)) return;
    setContextMenu({ x: e.clientX, y: e.clientY, target });
    setShowRolesSubmenu(false);
  };

  // The roles a target holds, as the menu toggles them: a member's own roles
  // plus any still waiting on their email; an invite's waiting roles.
  const toggleRole = async (target: MenuTarget, roleId: string) => {
    if (target.kind === 'invite') {
      if (pendingRoleIdsFor(target.email).includes(roleId)) await revokePendingRole(target.email, roleId);
      else await grantPendingRole(target.email, roleId);
      return;
    }
    const assigned = (userRoleMap.get(target.userId) || []).includes(roleId);
    const waiting = pendingRoleIdsFor(target.email).includes(roleId);
    if (!assigned && !waiting) {
      await assignRole(target.userId, roleId);
    } else {
      if (assigned) await unassignRole(target.userId, roleId);
      if (waiting && target.email) await revokePendingRole(target.email, roleId);
    }
    await fetchRoles();
  };

  const heldRoleIds = (target: MenuTarget): string[] =>
    target.kind === 'invite'
      ? pendingRoleIdsFor(target.email)
      : [...new Set([...(userRoleMap.get(target.userId) || []), ...pendingRoleIdsFor(target.email)])];

  const menuTitle = (target: MenuTarget) => (target.kind === 'invite' ? target.email : target.userName);

  return (
    <div className="space-y-4">
      {/* Context Menu */}
      {contextMenu && (() => {
        const menuWidth = 200;
        const submenuWidth = 200;
        let menuX = contextMenu.x;
        let menuY = contextMenu.y;
        if (menuX + menuWidth > window.innerWidth) menuX = window.innerWidth - menuWidth - 8;
        const submenuRight = menuX + menuWidth + submenuWidth > window.innerWidth;

        const { target } = contextMenu;
        const { canManage, canKick, canCancelInvite, canResetTwoFactor } = getMenuPermissions(target);
        const targetRoleIds = heldRoleIds(target);

        const hasRolesSection = canManage && assignableRoles.length > 0;
        const hasDanger = canKick || canCancelInvite;

        // Estimate height for bottom overflow
        const menuItemCount = (hasRolesSection ? 1 : 0) + (canResetTwoFactor ? 1 : 0) + (canKick ? 2 : 0) + (canCancelInvite ? 1 : 0);
        const menuHeight = 40 + menuItemCount * 36 + (hasDanger && hasRolesSection ? 1 : 0);
        if (menuY + menuHeight > window.innerHeight) menuY = window.innerHeight - menuHeight - 8;

        return (
          <>
            <div className="fixed inset-0 z-[60]" onClick={() => setContextMenu(null)} />
            <div
              className="fixed bg-slate-700 rounded-lg shadow-lg overflow-visible border border-slate-600 z-[70] min-w-[180px]"
              style={{ left: menuX, top: menuY }}
            >
              {/* User name header */}
              <div className="px-3 py-2 border-b border-slate-600">
                <span className="text-sm font-medium text-white">{menuTitle(target)}</span>
              </div>

              {/* Roles submenu (custom roles - multi-toggle) */}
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
                        const hasRole = targetRoleIds.includes(role.id);
                        return (
                          <button
                            key={role.id}
                            onClick={() => { void toggleRole(target, role.id); }}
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

              {canResetTwoFactor && target.kind === 'member' && onResetTwoFactor && (
                <button
                  onClick={() => {
                    setContextMenu(null);
                    onResetTwoFactor(target.userId, target.userName);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-slate-300 hover:bg-slate-600 text-sm"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>Reset 2FA</span>
                </button>
              )}

              {/* Kick & Ban - separator + red danger actions */}
              {canKick && target.kind === 'member' && (
                <>
                  {hasRolesSection && <div className="border-t border-slate-600" />}
                  <button
                    onClick={() => {
                      setContextMenu(null);
                      onRemoveMember(target.userId, target.userName);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-2 text-red-400 hover:bg-slate-600 text-sm"
                  >
                    <UserX className="w-3.5 h-3.5" />
                    <span>Kick {target.userName.split(' ')[0]}</span>
                  </button>
                  {onBanMember && (
                    <button
                      onClick={() => {
                        setContextMenu(null);
                        onBanMember(target.userId, target.userName);
                      }}
                      className="w-full flex items-center gap-2 px-3 py-2 text-red-400 hover:bg-slate-600 text-sm"
                    >
                      <ShieldBan className="w-3.5 h-3.5" />
                      <span>Ban {target.userName.split(' ')[0]}</span>
                    </button>
                  )}
                </>
              )}

              {canCancelInvite && target.kind === 'invite' && (
                <>
                  {hasRolesSection && <div className="border-t border-slate-600" />}
                  <button
                    onClick={() => {
                      setContextMenu(null);
                      void handleCancelInvite(target.email);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-2 text-red-400 hover:bg-slate-600 text-sm"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Cancel invite</span>
                  </button>
                </>
              )}

              {/* Menu is only shown when hasActions is true (checked in onContextMenu handler) */}
            </div>
          </>
        );
      })()}

      {/* Members / Bans. The page's own header names it and holds Invite. */}
      {isOwnerOrAdmin && (
        <SubTabs
          label="Members"
          value={activeTab}
          onChange={setActiveTab}
          className="border-b border-slate-700/70"
          tabs={[
            { id: 'members', label: 'Members', badge: <span className="ml-1.5 text-xs font-normal tabular-nums text-slate-400">{displayMembers.length}</span> },
            { id: 'bans', label: 'Bans', badge: bans.length > 0 ? <span className="ml-1.5 text-xs font-normal tabular-nums text-rose-300">{bans.length}</span> : undefined },
          ]}
        />
      )}

      {/* Bans Tab Content */}
      {activeTab === 'bans' && isOwnerOrAdmin && (
        <div className="overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/50">
          {bansLoading ? (
            <div className="flex flex-col items-center justify-center py-12">
              <div className="w-8 h-8 border-2 border-slate-600 border-t-slate-300 rounded-full animate-spin mb-3" />
              <p className="text-slate-400 text-sm">Loading bans...</p>
            </div>
          ) : bans.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-slate-500">
              <ShieldBan className="w-10 h-10 mb-2 opacity-30" />
              <p className="text-sm">No banned users</p>
            </div>
          ) : (
            <div>
              <div className="hidden sm:grid grid-cols-[1fr_1fr_80px] px-5 py-2.5 border-b border-slate-700/70 text-xs font-semibold text-slate-400">
                <span>User</span>
                <span>Reason</span>
                <span className="text-right">Actions</span>
              </div>
              {bans.map((ban) => {
                const banName = ban.userName || ban.userEmail || 'Unknown';
                return (
                  <div
                    key={ban.id}
                    className="flex flex-col sm:grid sm:grid-cols-[1fr_1fr_80px] sm:items-center px-5 py-3 border-b border-slate-700/60 last:border-b-0 hover:bg-slate-700/30 transition-colors group gap-2 sm:gap-0"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={`w-9 h-9 rounded-full ${getUserColor(ban.userId)} flex items-center justify-center shrink-0 opacity-50`}>
                        <span className="text-white text-sm font-medium">
                          {banName.charAt(0).toUpperCase()}
                        </span>
                      </div>
                      <div className="min-w-0">
                        <span className="text-white text-sm font-medium truncate block">{banName}</span>
                        {ban.userEmail && ban.userName && (
                          <p className="text-xs text-slate-500 truncate">{ban.userEmail}</p>
                        )}
                      </div>
                    </div>
                    <div className="text-sm text-slate-400 truncate pl-12 sm:pl-0">
                      {ban.reason || <span className="text-slate-600 italic">No reason given</span>}
                    </div>
                    <div className="flex sm:justify-end pl-12 sm:pl-0">
                      <button
                        onClick={() => handleUnban(ban.userId, banName)}
                        className="flex items-center gap-1 px-2 py-1 text-xs text-slate-400 hover:text-green-400 hover:bg-green-400/10 rounded transition-colors"
                        title="Unban"
                      >
                        <ShieldOff className="w-3.5 h-3.5" />
                        Unban
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Members Tab Content */}
      {activeTab === 'members' && (
        <>
          {/* Search */}
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setDisplayCount(PAGE_SIZE);
              }}
              placeholder="Search members..."
              className="h-9 w-full rounded-lg border border-slate-600 bg-slate-900 pl-10 pr-4 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 p-0.5 hover:bg-slate-700 rounded"
              >
                <X className="w-3.5 h-3.5 text-slate-400" />
              </button>
            )}
          </div>

          {/* Table */}
          <div className="overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/50">
            {/* Table Header */}
            <div className="hidden sm:grid grid-cols-[1fr_auto] px-5 py-2.5 border-b border-slate-700/70 text-xs font-semibold text-slate-400">
              <span>Member</span>
              <span className="px-2 text-right">{assignableRoles.length > 0 ? 'Roles' : ''}</span>
            </div>

            {/* Table Rows */}
            {visibleMembers.length === 0 && filteredInvites.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-slate-500">
                <Users className="w-10 h-10 mb-2 opacity-30" />
                <p className="text-sm">{searchQuery ? 'No members match your search' : 'No members found'}</p>
              </div>
            ) : (
              <div>
                {visibleMembers.map((member) => {
                  const memberName = member.user.name || member.user.email || 'Unknown';
                  const isCurrentUser = member.user.id === currentUserId;
                  const target: MenuTarget = {
                    kind: 'member',
                    userId: member.user.id,
                    userName: memberName,
                    memberRole: member.role,
                    email: member.user.email,
                    mfaEnabled: member.user.mfaEnabled === true,
                  };
                  const memberRoleIds = heldRoleIds(target);
                  const memberCustomRoles = assignableRoles.filter((r) => memberRoleIds.includes(r.id));

                  return (
                    <div
                      key={member.user.id}
                      className="flex flex-col sm:grid sm:grid-cols-[1fr_auto] sm:items-center px-5 py-3 border-b border-slate-700/60 last:border-b-0 hover:bg-slate-700/30 transition-colors gap-2 sm:gap-0"
                      onContextMenu={(e) => openMenuAtPointer(e, target)}
                    >
                      {/* Member */}
                      <div className="flex items-center gap-3 min-w-0">
                        {member.user.avatarUrl ? (
                          <img
                            src={member.user.avatarUrl}
                            alt=""
                            className="w-9 h-9 rounded-full shrink-0"
                          />
                        ) : (
                          <div className={`w-9 h-9 rounded-full ${getUserColor(member.user.id)} flex items-center justify-center shrink-0`}>
                            <span className="text-white text-sm font-medium">
                              {memberName.charAt(0).toUpperCase()}
                            </span>
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-slate-100 text-sm font-semibold truncate">{memberName}</span>
                            {member.role === 'owner' && (
                              <span
                                className="inline-flex items-center gap-1 rounded-md px-1.5 py-[3px] text-[11px] font-semibold leading-none bg-slate-700/70 text-slate-300 shrink-0"
                                title="Server owner"
                              >
                                <Crown className="w-3 h-3" />
                                Owner
                              </span>
                            )}
                            {isCurrentUser && (
                              <span className="text-xs text-slate-400 shrink-0">(you)</span>
                            )}
                          </div>
                          {member.user.email && member.user.name && (
                            <p className="text-xs text-slate-400 truncate">{member.user.email}</p>
                          )}
                        </div>
                      </div>

                      {/* Right side: custom role badges + a visible "⋯" actions
                          button (kick/ban/roles) so the menu is discoverable
                          instead of right-click-only. */}
                      <div className="flex items-center gap-1.5 flex-wrap justify-end pl-12 sm:pl-0 sm:px-2">
                        {memberCustomRoles.map((role) => <RoleBadge key={role.id} role={role} />)}
                        {targetHasActions(target) && (
                          <button
                            type="button"
                            onClick={(e) => openMenuFromButton(e, target)}
                            className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-600/70 focus:outline-none focus:ring-2 focus:ring-blue-500/50 transition-colors shrink-0"
                            title={`Manage ${memberName.split(' ')[0]}`}
                            aria-label={`Manage ${memberName}`}
                          >
                            <MoreVertical className="w-4 h-4" />
                          </button>
                        )}
                      </div>

                    </div>
                  );
                })}

                {/* Invited — sent by email, not accepted yet. Roles given here
                    are waiting for them and apply when they first sign in. */}
                {filteredInvites.length > 0 && (
                  <>
                    <div className="px-5 py-2 border-b border-slate-700/60 bg-slate-900/40 text-xs font-semibold text-slate-400">
                      Invited <span className="ml-1 font-normal tabular-nums text-slate-500">{filteredInvites.length}</span>
                    </div>
                    {filteredInvites.map((invite) => {
                      const target: MenuTarget = { kind: 'invite', email: invite.email };
                      const status = inviteStatus(invite.expiresAt);
                      const waitingRoleIds = pendingRoleIdsFor(invite.email);
                      const waitingRoles = assignableRoles.filter((r) => waitingRoleIds.includes(r.id));
                      return (
                        <div
                          key={`invite:${invite.email}`}
                          className="flex flex-col sm:grid sm:grid-cols-[1fr_auto] sm:items-center px-5 py-3 border-b border-slate-700/60 last:border-b-0 hover:bg-slate-700/30 transition-colors gap-2 sm:gap-0"
                          onContextMenu={(e) => openMenuAtPointer(e, target)}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="w-9 h-9 rounded-full border border-dashed border-slate-600 flex items-center justify-center shrink-0">
                              <Mail className="w-4 h-4 text-slate-400" aria-hidden />
                            </div>
                            <div className="min-w-0">
                              <span className="text-slate-100 text-sm font-semibold truncate block">{invite.email}</span>
                              <p className={`text-xs truncate ${status.expired ? 'text-amber-300' : 'text-slate-400'}`}>{status.text}</p>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 flex-wrap justify-end pl-12 sm:pl-0 sm:px-2">
                            {waitingRoles.map((role) => <RoleBadge key={role.id} role={role} />)}
                            {targetHasActions(target) && (
                              <button
                                type="button"
                                onClick={(e) => openMenuFromButton(e, target)}
                                className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-600/70 focus:outline-none focus:ring-2 focus:ring-blue-500/50 transition-colors shrink-0"
                                title={`Manage invite for ${invite.email}`}
                                aria-label={`Manage invite for ${invite.email}`}
                              >
                                <MoreVertical className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
              </div>
            )}

            {/* Show More */}
            {hasMore && (
              <button
                onClick={() => setDisplayCount(c => c + PAGE_SIZE)}
                className="w-full py-3 text-sm text-blue-300 hover:text-blue-200 hover:bg-slate-700/30 transition-colors border-t border-slate-700/60"
              >
                Show {Math.min(PAGE_SIZE, filteredMembers.length - displayCount)} more members
              </button>
            )}
          </div>

          {/* Result Count */}
          {searchQuery && (
            <p className="text-xs text-slate-500">
              Showing {filteredMembers.length} of {displayMembers.length} members
            </p>
          )}
        </>
      )}
    </div>
  );
};

export default MembersTable;
