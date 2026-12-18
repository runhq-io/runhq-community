/**
 * Organization Store
 *
 * Zustand store for team/organization management.
 */

import { create } from 'zustand';

// Module-level flag to prevent setting up listeners multiple times
let listenersInitialized = false;
let unsubscribers: Array<() => void> = [];

export type OrgRole = 'owner' | 'admin' | 'member';

export interface OrganizationInfo {
  id: string;
  name: string;
  slug?: string;
  ownerId: string;
  avatarUrl?: string;
  role: OrgRole;
  createdAt: string;
  updatedAt: string;
}

export interface OrgMember {
  user: {
    id: string;
    email: string | null;
    name: string | null;
    avatarUrl: string | null;
  };
  role: OrgRole;
  joinedAt: string;
}

export interface PendingInvite {
  token: string;
  orgName: string;
  role: OrgRole;
  expiresAt: string;
}

export interface SharedTaskInfo {
  id: string;
  name: string;
  description?: string;
  agentId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  // Streaming state
  isStreaming?: boolean;
  lastFrame?: {
    type: 'browser' | 'terminal' | 'chat' | 'files';
    data: string;
    timestamp: number;
  };
}

interface OrganizationState {
  // State
  organizations: Map<string, OrganizationInfo>;
  selectedOrgId: string | null;
  members: Map<string, OrgMember[]>; // orgId -> members
  pendingInvites: PendingInvite[];
  sharedTasks: Map<string, SharedTaskInfo[]>; // orgId -> tasks
  isLoading: boolean;

  // Subscribed task streaming
  subscribedTaskId: string | null;
  streamingFrames: Map<string, { type: string; data: string; timestamp: number }>;

  // Actions
  fetchOrganizations: () => Promise<void>;
  createOrganization: (name: string, slug?: string) => Promise<string | null>;
  updateOrganization: (orgId: string, updates: { name?: string; slug?: string; avatarUrl?: string }) => Promise<boolean>;
  deleteOrganization: (orgId: string) => Promise<boolean>;
  setSelectedOrg: (orgId: string | null) => void;

  // Members
  fetchMembers: (orgId: string) => Promise<void>;
  inviteMember: (orgId: string, email: string, role: OrgRole) => Promise<boolean>;
  removeMember: (orgId: string, userId: string) => Promise<boolean>;
  updateMemberRole: (orgId: string, userId: string, role: OrgRole) => Promise<boolean>;
  leaveOrganization: (orgId: string) => Promise<boolean>;

  // Invites
  fetchPendingInvites: () => Promise<void>;
  acceptInvite: (token: string) => Promise<boolean>;

  // Task sharing
  shareTask: (taskId: string, orgId: string) => Promise<boolean>;
  unshareTask: (taskId: string) => Promise<boolean>;
  fetchOrgTasks: (orgId: string) => Promise<void>;

  // Streaming
  subscribeToTask: (taskId: string) => Promise<boolean>;
  unsubscribeFromTask: (taskId: string) => Promise<void>;
  sendTaskFrame: (taskId: string, frameType: string, data: string) => Promise<void>;
  sendRemoteInput: (taskId: string, input: string) => Promise<void>;

  // Listeners
  setupListeners: () => void;

  // Selectors
  getOrganization: (orgId: string) => OrganizationInfo | undefined;
  getOrgList: () => OrganizationInfo[];
  getMembers: (orgId: string) => OrgMember[];
  getSharedTasks: (orgId: string) => SharedTaskInfo[];
}

export const useOrganizationStore = create<OrganizationState>()((set, get) => ({
  // Initial state
  organizations: new Map(),
  selectedOrgId: null,
  members: new Map(),
  pendingInvites: [],
  sharedTasks: new Map(),
  isLoading: false,
  subscribedTaskId: null,
  streamingFrames: new Map(),

  // Fetch organizations
  fetchOrganizations: async () => {
    set({ isLoading: true });
    try {
      await window.server.org?.getOrgs?.();
      // Response arrives async via listener
      setTimeout(() => {
        if (get().isLoading) {
          set({ isLoading: false });
        }
      }, 100);
    } catch (error) {
      console.error('Failed to fetch organizations:', error);
      set({ isLoading: false });
    }
  },

  // Create organization
  createOrganization: async (name, slug) => {
    try {
      const result = await window.server.org?.create?.(name, slug);
      if (result?.success) {
        // Response arrives async via listener
        return 'pending';
      }
      return null;
    } catch (error) {
      console.error('Failed to create organization:', error);
      return null;
    }
  },

  // Update organization
  updateOrganization: async (orgId, updates) => {
    try {
      const result = await window.server.org?.update?.(orgId, updates);
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to update organization:', error);
      return false;
    }
  },

  // Delete organization
  deleteOrganization: async (orgId) => {
    try {
      const result = await window.server.org?.delete?.(orgId);
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to delete organization:', error);
      return false;
    }
  },

  setSelectedOrg: (orgId) => {
    set({ selectedOrgId: orgId });
    if (orgId) {
      // Auto-fetch members and tasks when org is selected
      get().fetchMembers(orgId);
      get().fetchOrgTasks(orgId);
    }
  },

  // Fetch members
  fetchMembers: async (orgId) => {
    try {
      await window.server.org?.getMembers?.(orgId);
      // Response arrives async via listener
    } catch (error) {
      console.error('Failed to fetch members:', error);
    }
  },

  // Invite member
  inviteMember: async (orgId, email, role) => {
    try {
      const result = await window.server.org?.inviteMember?.(orgId, email, role);
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to invite member:', error);
      return false;
    }
  },

  // Remove member
  removeMember: async (orgId, userId) => {
    try {
      const result = await window.server.org?.removeMember?.(orgId, userId);
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to remove member:', error);
      return false;
    }
  },

  // Update member role
  updateMemberRole: async (orgId, userId, role) => {
    try {
      const result = await window.server.org?.updateMemberRole?.(orgId, userId, role);
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to update member role:', error);
      return false;
    }
  },

  // Leave organization
  leaveOrganization: async (orgId) => {
    try {
      const result = await window.server.org?.leave?.(orgId);
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to leave organization:', error);
      return false;
    }
  },

  // Fetch pending invites
  fetchPendingInvites: async () => {
    try {
      await window.server.org?.getPendingInvites?.();
      // Response arrives async via listener
    } catch (error) {
      console.error('Failed to fetch pending invites:', error);
    }
  },

  // Accept invite
  acceptInvite: async (token) => {
    try {
      const result = await window.server.org?.acceptInvite?.(token);
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to accept invite:', error);
      return false;
    }
  },

  // Share task with org
  shareTask: async (taskId, orgId) => {
    try {
      const result = await window.server.org?.shareTask?.(taskId, orgId);
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to share task:', error);
      return false;
    }
  },

  // Unshare task
  unshareTask: async (taskId) => {
    try {
      const result = await window.server.org?.unshareTask?.(taskId);
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to unshare task:', error);
      return false;
    }
  },

  // Fetch org tasks
  fetchOrgTasks: async (orgId) => {
    try {
      await window.server.org?.getOrgTasks?.(orgId);
      // Response arrives async via listener
    } catch (error) {
      console.error('Failed to fetch org tasks:', error);
    }
  },

  // Subscribe to task streaming
  subscribeToTask: async (taskId) => {
    try {
      const result = await window.server.org?.subscribeTaskView?.(taskId);
      if (result?.success) {
        set({ subscribedTaskId: taskId });
      }
      return result?.success ?? false;
    } catch (error) {
      console.error('Failed to subscribe to task:', error);
      return false;
    }
  },

  // Unsubscribe from task
  unsubscribeFromTask: async (taskId) => {
    try {
      await window.server.org?.unsubscribeTaskView?.(taskId);
      set({ subscribedTaskId: null });
    } catch (error) {
      console.error('Failed to unsubscribe from task:', error);
    }
  },

  // Send task frame (host streaming)
  sendTaskFrame: async (taskId, frameType, data) => {
    try {
      await window.server.org?.sendTaskViewFrame?.(taskId, frameType, data);
    } catch (error) {
      console.error('Failed to send task frame:', error);
    }
  },

  // Send remote input (viewer sending to host)
  sendRemoteInput: async (taskId, input) => {
    try {
      await window.server.org?.sendRemoteInput?.(taskId, input);
    } catch (error) {
      console.error('Failed to send remote input:', error);
    }
  },

  // Setup listeners for async responses
  setupListeners: () => {
    if (listenersInitialized) return;
    listenersInitialized = true;

    // Clean up existing listeners
    unsubscribers.forEach(unsub => unsub());
    unsubscribers = [];

    // Note: Add listeners here when org API is implemented
    // Example:
    // if (window.server.org?.onOrgsList) {
    //   unsubscribers.push(window.server.org.onOrgsList((orgs) => {
    //     const organizations = new Map<string, OrganizationInfo>();
    //     for (const org of orgs) {
    //       organizations.set(org.id, org);
    //     }
    //     set({ organizations, isLoading: false });
    //   }));
    // }
  },

  // Selectors
  getOrganization: (orgId) => get().organizations.get(orgId),
  getOrgList: () => Array.from(get().organizations.values()),
  getMembers: (orgId) => get().members.get(orgId) || [],
  getSharedTasks: (orgId) => get().sharedTasks.get(orgId) || [],
}));

// Selector hooks
export const useOrganization = (orgId: string) =>
  useOrganizationStore((state) => state.organizations.get(orgId));

export const useOrgMembers = (orgId: string) =>
  useOrganizationStore((state) => state.members.get(orgId) || []);

export const useSharedTasks = (orgId: string) =>
  useOrganizationStore((state) => state.sharedTasks.get(orgId) || []);

export const usePendingInvites = () =>
  useOrganizationStore((state) => state.pendingInvites);

export const useStreamingFrame = (taskId: string) =>
  useOrganizationStore((state) => state.streamingFrames.get(taskId));
