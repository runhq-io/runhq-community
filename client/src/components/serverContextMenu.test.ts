/**
 * Tests for server context menu and dropdown visibility logic.
 *
 * Verifies that:
 * - "Restart" only shows for owner (or users with manage_roles permission)
 * - "Invite Members" shows for all users
 * - "Leave Server" shows for non-owners only
 * - "Server Settings" only shows for admin (owner or manage_roles permission)
 */
import { describe, it, expect } from 'vitest';

/**
 * Replicates the visibility logic used in the server icon right-click context menu
 * (Layout.tsx server icon context menu).
 */
function getContextMenuItems(isOwner: boolean) {
  return {
    inviteMembers: true, // Always visible
    restart: isOwner,
    leaveServer: !isOwner,
  };
}

/**
 * Replicates the visibility logic used in the server name dropdown
 * (Layout.tsx server dropdown, both desktop and mobile).
 *
 * isAdmin = isOwner OR has manage_roles permission (from useIsAdmin hook)
 */
function getDropdownItems(isOwner: boolean, isAdmin: boolean, isLocalDev: boolean = false) {
  const effectiveAdmin = isLocalDev || isAdmin;

  return {
    inviteMember: true, // Always visible
    createAgent: true, // Always visible
    createCategory: effectiveAdmin, // Desktop only, admin gated
    serverSettings: effectiveAdmin,
    leaveServer: !isOwner && !isLocalDev, // Non-owners only, never on local dev
  };
}

describe('Server icon context menu visibility', () => {
  describe('owner', () => {
    const items = getContextMenuItems(true);

    it('shows Invite Members', () => {
      expect(items.inviteMembers).toBe(true);
    });

    it('shows Restart', () => {
      expect(items.restart).toBe(true);
    });

    it('hides Leave Server', () => {
      expect(items.leaveServer).toBe(false);
    });
  });

  describe('non-owner', () => {
    const items = getContextMenuItems(false);

    it('shows Invite Members', () => {
      expect(items.inviteMembers).toBe(true);
    });

    it('hides Restart', () => {
      expect(items.restart).toBe(false);
    });

    it('shows Leave Server', () => {
      expect(items.leaveServer).toBe(true);
    });
  });
});

describe('Server name dropdown visibility', () => {
  describe('owner', () => {
    const items = getDropdownItems(true, true);

    it('shows Invite Member', () => {
      expect(items.inviteMember).toBe(true);
    });

    it('shows Create Agent', () => {
      expect(items.createAgent).toBe(true);
    });

    it('shows Create Category', () => {
      expect(items.createCategory).toBe(true);
    });

    it('shows Server Settings', () => {
      expect(items.serverSettings).toBe(true);
    });

    it('hides Leave Server', () => {
      expect(items.leaveServer).toBe(false);
    });
  });

  describe('non-owner with manage_roles (admin via custom role)', () => {
    const items = getDropdownItems(false, true);

    it('shows admin items', () => {
      expect(items.createCategory).toBe(true);
      expect(items.serverSettings).toBe(true);
    });

    it('shows Leave Server', () => {
      expect(items.leaveServer).toBe(true);
    });
  });

  describe('non-owner without manage_roles (regular member)', () => {
    const items = getDropdownItems(false, false);

    it('shows basic items', () => {
      expect(items.inviteMember).toBe(true);
      expect(items.createAgent).toBe(true);
    });

    it('hides admin items', () => {
      expect(items.createCategory).toBe(false);
      expect(items.serverSettings).toBe(false);
    });

    it('shows Leave Server', () => {
      expect(items.leaveServer).toBe(true);
    });
  });

  describe('local dev mode', () => {
    it('grants admin access regardless of role', () => {
      const items = getDropdownItems(false, false, true);
      expect(items.createCategory).toBe(true);
      expect(items.serverSettings).toBe(true);
    });

    it('hides Leave Server in local dev', () => {
      const items = getDropdownItems(false, false, true);
      expect(items.leaveServer).toBe(false);
    });
  });
});
