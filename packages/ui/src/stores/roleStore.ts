/**
 * Role Store - Discord-style server roles & permissions
 *
 * Manages roles, user-role assignments, and channel overrides.
 */

import { create } from 'zustand';
import type { ServerRole, ChannelRoleOverride, CategoryRoleOverride, AgentRoleOverride, ProjectRoleOverride } from '@runhq/server-protocol';

let listenersInitialized = false;

interface RoleState {
  // State
  roles: ServerRole[];
  userRoleMap: Map<string, string[]>; // userId → roleIds
  /**
   * Roles granted to an invited email, held until that person first signs in
   * (then they become userRoleMap entries). Lower-cased email → roleIds.
   * Holds invitees' emails, so only fetched by people who manage roles; null
   * until fetched.
   */
  pendingGrants: Map<string, string[]> | null;
  channelOverrides: Map<string, ChannelRoleOverride[]>; // channelId → overrides
  categoryOverrides: Map<string, CategoryRoleOverride[]>; // categoryId → overrides
  agentOverrides: Map<string, AgentRoleOverride[]>; // agentId → overrides
  projectOverrides: Map<string, ProjectRoleOverride[]>; // projectId → overrides

  // Actions
  hydrateRoles: (data: { roles: ServerRole[]; userRoles: { userId: string; roleId: string }[] }) => void;
  fetchRoles: () => Promise<void>;
  createRole: (name: string, color?: string, permissions?: Record<string, boolean>) => Promise<string | null>;
  updateRole: (roleId: string, updates: { name?: string; color?: string; position?: number; permissions?: Record<string, boolean> }) => Promise<boolean>;
  deleteRole: (roleId: string) => Promise<boolean>;
  reorderRoles: (roleIds: string[]) => Promise<boolean>;
  assignRole: (userId: string, roleId: string) => Promise<boolean>;
  unassignRole: (userId: string, roleId: string) => Promise<boolean>;
  fetchPendingGrants: () => Promise<void>;
  grantPendingRole: (email: string, roleId: string) => Promise<boolean>;
  revokePendingRole: (email: string, roleId: string) => Promise<boolean>;
  clearPendingRoles: (email: string) => Promise<boolean>;
  fetchChannelOverrides: (channelId: string) => Promise<void>;
  setChannelOverride: (channelId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>) => Promise<boolean>;
  removeChannelOverride: (channelId: string, roleId: string) => Promise<boolean>;
  toggleChannelPrivate: (channelId: string, isPrivate: boolean) => Promise<boolean>;
  fetchCategoryOverrides: (categoryId: string) => Promise<void>;
  setCategoryOverride: (categoryId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>) => Promise<boolean>;
  removeCategoryOverride: (categoryId: string, roleId: string) => Promise<boolean>;
  fetchAgentOverrides: (agentId: string) => Promise<void>;
  setAgentOverride: (agentId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>) => Promise<boolean>;
  removeAgentOverride: (agentId: string, roleId: string) => Promise<boolean>;
  fetchProjectOverrides: (projectId: string) => Promise<void>;
  setProjectOverride: (projectId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>) => Promise<boolean>;
  removeProjectOverride: (projectId: string, roleId: string) => Promise<boolean>;

  // Getters
  getUserRoles: (userId: string) => ServerRole[];
  getEveryoneRole: () => ServerRole | undefined;

  // Lifecycle
  setupRoleListeners: () => () => void;
  clearAll: () => void;
}

export const useRoleStore = create<RoleState>()((set, get) => ({
  roles: [],
  userRoleMap: new Map(),
  pendingGrants: null,
  channelOverrides: new Map(),
  categoryOverrides: new Map(),
  agentOverrides: new Map(),
  projectOverrides: new Map(),

  // Hydrate roles from pre-fetched data (no HTTP call)
  hydrateRoles: ({ roles, userRoles }) => {
    const map = new Map<string, string[]>();
    for (const { userId, roleId } of userRoles) {
      const existing = map.get(userId) || [];
      existing.push(roleId);
      map.set(userId, existing);
    }
    set({ roles, userRoleMap: map });
  },

  fetchRoles: async () => {
    if (!window.server?.roles?.list) {
      console.warn('[RoleStore] Server not connected, skipping fetchRoles');
      return;
    }
    try {
      const { roles, userRoles } = await window.server.roles.list();
      const map = new Map<string, string[]>();
      for (const { userId, roleId } of userRoles) {
        const existing = map.get(userId) || [];
        existing.push(roleId);
        map.set(userId, existing);
      }
      set({ roles, userRoleMap: map });
    } catch (err) {
      console.error('[RoleStore] Failed to fetch roles:', err);
    }
  },

  createRole: async (name, color, permissions) => {
    if (!window.server?.roles?.create) {
      console.error('[RoleStore] Server not connected, cannot create role');
      return null;
    }
    try {
      const role = await window.server.roles.create({ name, color, permissions });
      return role.id;
    } catch (err) {
      console.error('[RoleStore] Failed to create role:', err);
      return null;
    }
  },

  updateRole: async (roleId, updates) => {
    try {
      await window.server.roles.update(roleId, updates);
      return true;
    } catch (err) {
      console.error('[RoleStore] Failed to update role:', err);
      return false;
    }
  },

  deleteRole: async (roleId) => {
    try {
      return await window.server.roles.delete(roleId);
    } catch (err) {
      console.error('[RoleStore] Failed to delete role:', err);
      return false;
    }
  },

  reorderRoles: async (roleIds) => {
    try {
      return await window.server.roles.reorder(roleIds);
    } catch (err) {
      console.error('[RoleStore] Failed to reorder roles:', err);
      return false;
    }
  },

  assignRole: async (userId, roleId) => {
    try {
      return await window.server.roles.assignUser(roleId, userId);
    } catch (err) {
      console.error('[RoleStore] Failed to assign role:', err);
      return false;
    }
  },

  unassignRole: async (userId, roleId) => {
    try {
      return await window.server.roles.unassignUser(roleId, userId);
    } catch (err) {
      console.error('[RoleStore] Failed to unassign role:', err);
      return false;
    }
  },

  fetchPendingGrants: async () => {
    try {
      const grants = await window.server.roles.listPendingGrants();
      const map = new Map<string, string[]>();
      for (const { email, roleId } of grants) {
        map.set(email, [...(map.get(email) || []), roleId]);
      }
      set({ pendingGrants: map });
    } catch (err) {
      console.error('[RoleStore] Failed to fetch invited roles:', err);
    }
  },

  grantPendingRole: async (email, roleId) => {
    try {
      const ok = await window.server.roles.grantPending(roleId, email);
      if (ok) await get().fetchPendingGrants();
      return ok;
    } catch (err) {
      console.error('[RoleStore] Failed to grant invited role:', err);
      return false;
    }
  },

  revokePendingRole: async (email, roleId) => {
    try {
      const ok = await window.server.roles.revokePending(roleId, email);
      if (ok) await get().fetchPendingGrants();
      return ok;
    } catch (err) {
      console.error('[RoleStore] Failed to revoke invited role:', err);
      return false;
    }
  },

  clearPendingRoles: async (email) => {
    try {
      const ok = await window.server.roles.clearPending(email);
      if (ok) await get().fetchPendingGrants();
      return ok;
    } catch (err) {
      console.error('[RoleStore] Failed to clear invited roles:', err);
      return false;
    }
  },

  fetchChannelOverrides: async (channelId) => {
    try {
      const overrides = await window.server.roles.getChannelOverrides(channelId);
      set((state) => {
        const updated = new Map(state.channelOverrides);
        updated.set(channelId, overrides);
        return { channelOverrides: updated };
      });
    } catch (err) {
      console.error('[RoleStore] Failed to fetch channel overrides:', err);
    }
  },

  setChannelOverride: async (channelId, roleId, allow, deny) => {
    try {
      const success = await window.server.roles.setChannelOverride(channelId, roleId, allow, deny);
      if (success) get().fetchChannelOverrides(channelId);
      return success;
    } catch (err) {
      console.error('[RoleStore] Failed to set channel override:', err);
      return false;
    }
  },

  removeChannelOverride: async (channelId, roleId) => {
    try {
      const success = await window.server.roles.removeChannelOverride(channelId, roleId);
      if (success) get().fetchChannelOverrides(channelId);
      return success;
    } catch (err) {
      console.error('[RoleStore] Failed to remove channel override:', err);
      return false;
    }
  },

  toggleChannelPrivate: async (channelId, isPrivate) => {
    try {
      return await window.server.roles.toggleChannelPrivate(channelId, isPrivate);
    } catch (err) {
      console.error('[RoleStore] Failed to toggle channel visibility:', err);
      return false;
    }
  },

  fetchCategoryOverrides: async (categoryId) => {
    try {
      const overrides = await window.server.roles.getCategoryOverrides(categoryId);
      set((state) => {
        const updated = new Map(state.categoryOverrides);
        updated.set(categoryId, overrides);
        return { categoryOverrides: updated };
      });
    } catch (err) {
      console.error('[RoleStore] Failed to fetch category overrides:', err);
    }
  },

  setCategoryOverride: async (categoryId, roleId, allow, deny) => {
    try {
      const success = await window.server.roles.setCategoryOverride(categoryId, roleId, allow, deny);
      if (success) get().fetchCategoryOverrides(categoryId);
      return success;
    } catch (err) {
      console.error('[RoleStore] Failed to set category override:', err);
      return false;
    }
  },

  removeCategoryOverride: async (categoryId, roleId) => {
    try {
      const success = await window.server.roles.removeCategoryOverride(categoryId, roleId);
      if (success) get().fetchCategoryOverrides(categoryId);
      return success;
    } catch (err) {
      console.error('[RoleStore] Failed to remove category override:', err);
      return false;
    }
  },

  fetchAgentOverrides: async (agentId) => {
    try {
      const overrides = await window.server.roles.getAgentOverrides(agentId);
      set((state) => {
        const updated = new Map(state.agentOverrides);
        updated.set(agentId, overrides);
        return { agentOverrides: updated };
      });
    } catch (err) {
      console.error('[RoleStore] Failed to fetch agent overrides:', err);
    }
  },

  setAgentOverride: async (agentId, roleId, allow, deny) => {
    try {
      const success = await window.server.roles.setAgentOverride(agentId, roleId, allow, deny);
      if (success) get().fetchAgentOverrides(agentId);
      return success;
    } catch (err) {
      console.error('[RoleStore] Failed to set agent override:', err);
      return false;
    }
  },

  removeAgentOverride: async (agentId, roleId) => {
    try {
      const success = await window.server.roles.removeAgentOverride(agentId, roleId);
      if (success) get().fetchAgentOverrides(agentId);
      return success;
    } catch (err) {
      console.error('[RoleStore] Failed to remove agent override:', err);
      return false;
    }
  },

  fetchProjectOverrides: async (projectId) => {
    try {
      const overrides = await window.server.roles.getProjectOverrides(projectId);
      set((state) => {
        const updated = new Map(state.projectOverrides);
        updated.set(projectId, overrides);
        return { projectOverrides: updated };
      });
    } catch (err) {
      console.error('[RoleStore] Failed to fetch project overrides:', err);
    }
  },

  setProjectOverride: async (projectId, roleId, allow, deny) => {
    try {
      const success = await window.server.roles.setProjectOverride(projectId, roleId, allow, deny);
      if (success) get().fetchProjectOverrides(projectId);
      return success;
    } catch (err) {
      console.error('[RoleStore] Failed to set project override:', err);
      return false;
    }
  },

  removeProjectOverride: async (projectId, roleId) => {
    try {
      const success = await window.server.roles.removeProjectOverride(projectId, roleId);
      if (success) get().fetchProjectOverrides(projectId);
      return success;
    } catch (err) {
      console.error('[RoleStore] Failed to remove project override:', err);
      return false;
    }
  },

  getUserRoles: (userId: string) => {
    const state = get();
    const roleIds = state.userRoleMap.get(userId) || [];
    return state.roles.filter(r => roleIds.includes(r.id));
  },

  getEveryoneRole: () => {
    return get().roles.find(r => r.isEveryone);
  },

  setupRoleListeners: () => {
    if (listenersInitialized) return () => {};
    listenersInitialized = true;

    const unsubs: (() => void)[] = [];

    unsubs.push(window.server.roles.onRoleCreated((data: any) => {
      const role = data.role as ServerRole;
      set((state) => {
        if (state.roles.some(r => r.id === role.id)) return state;
        return { roles: [...state.roles, role].sort((a, b) => a.position - b.position) };
      });
    }));

    unsubs.push(window.server.roles.onRoleUpdated((data: any) => {
      const role = data.role as ServerRole;
      set((state) => ({
        roles: state.roles.map(r => r.id === role.id ? role : r).sort((a, b) => a.position - b.position),
      }));
    }));

    unsubs.push(window.server.roles.onRoleDeleted((data: any) => {
      const { roleId } = data as { roleId: string };
      set((state) => ({
        roles: state.roles.filter(r => r.id !== roleId),
      }));
    }));

    unsubs.push(window.server.roles.onUserAssigned((data: any) => {
      const { userId, roleId } = data as { userId: string; roleId: string };
      set((state) => {
        const map = new Map(state.userRoleMap);
        const existing = map.get(userId) || [];
        if (!existing.includes(roleId)) {
          map.set(userId, [...existing, roleId]);
        }
        return { userRoleMap: map };
      });
    }));

    unsubs.push(window.server.roles.onUserUnassigned((data: any) => {
      const { userId, roleId } = data as { userId: string; roleId: string };
      set((state) => {
        const map = new Map(state.userRoleMap);
        const existing = map.get(userId) || [];
        map.set(userId, existing.filter(id => id !== roleId));
        return { userRoleMap: map };
      });
    }));

    unsubs.push(window.server.roles.onRoleList((data: any) => {
      const { roles, userRoles } = data as { roles: ServerRole[]; userRoles: { userId: string; roleId: string }[] };
      const map = new Map<string, string[]>();
      for (const { userId, roleId } of userRoles) {
        const existing = map.get(userId) || [];
        existing.push(roleId);
        map.set(userId, existing);
      }
      set({ roles, userRoleMap: map });
    }));

    // Grants changed (an admin edited them, or an invitee signed in and
    // redeemed theirs). The signal carries no emails; whoever already holds the
    // list refetches it.
    unsubs.push(window.server.roles.onPendingChanged(() => {
      if (get().pendingGrants !== null) void get().fetchPendingGrants();
    }));

    return () => {
      unsubs.forEach(fn => fn());
      listenersInitialized = false;
    };
  },

  clearAll: () => {
    set({
      roles: [],
      userRoleMap: new Map(),
      pendingGrants: null,
      channelOverrides: new Map(),
      categoryOverrides: new Map(),
      agentOverrides: new Map(),
      projectOverrides: new Map(),
    });
  },
}));

// Selector hooks
export const useServerRoles = () => useRoleStore((state) => state.roles);
export const useUserRoles = (userId: string) => useRoleStore((state) => state.getUserRoles(userId));
export const useEveryoneRole = () => useRoleStore((state) => state.getEveryoneRole());
export const useChannelOverrides = (channelId: string | null) =>
  useRoleStore((state) => channelId ? state.channelOverrides.get(channelId) || [] : []);
export const useCategoryOverrides = (categoryId: string | null) =>
  useRoleStore((state) => categoryId ? state.categoryOverrides.get(categoryId) || [] : []);
export const useAgentOverrides = (agentId: string | null) =>
  useRoleStore((state) => agentId ? state.agentOverrides.get(agentId) || [] : []);
export const useProjectOverrides = (projectId: string | null) =>
  useRoleStore((state) => projectId ? state.projectOverrides.get(projectId) || [] : []);
