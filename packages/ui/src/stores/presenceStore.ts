/**
 * Presence Store - Tracks connected users
 *
 * Real-time presence updates from server.
 */

import { create } from 'zustand';
import type { ConnectedUser } from '@runhq/server-protocol';
import { useAuthStore } from './authStore';

// Module-level flag to prevent setting up listeners multiple times
let listenersInitialized = false;

// Store unsubscribe function for cleanup
let presenceUnsubscriber: (() => void) | null = null;
let authUnsubscriber: (() => void) | null = null;

interface PresenceState {
  // State
  users: ConnectedUser[];

  // Actions
  setupPresenceListener: () => () => void;

  // Computed selectors
  getUserCount: () => number;
}

export const usePresenceStore = create<PresenceState>()((set, get) => ({
  // Initial state
  users: [],

  setupPresenceListener: () => {
    // Prevent setting up listeners multiple times
    if (listenersInitialized) {
      return () => {};
    }
    listenersInitialized = true;

    // Clean up any existing listener first
    if (presenceUnsubscriber) {
      presenceUnsubscriber();
    }

    // Real-time presence updates from server
    // The payload may be the users array directly or { type, users } message object
    presenceUnsubscriber = window.server.presence.onUpdate((data) => {
      const users = Array.isArray(data) ? data : data?.users || [];
      console.log('[PresenceStore] Presence update:', users.length, 'users');
      set({ users });
    });

    // Send display name to server when auth store loads (fixes "anonymous" for local dev)
    const sendNameIfReady = () => {
      const user = useAuthStore.getState().user;
      const name = user?.username || user?.name;
      if (name) {
        window.server.presence.setName(name);
      }
    };
    // Send immediately if already available
    sendNameIfReady();
    // Also subscribe to future changes
    authUnsubscriber = useAuthStore.subscribe((state, prevState) => {
      const name = state.user?.username || state.user?.name;
      const prevName = prevState.user?.username || prevState.user?.name;
      if (name && name !== prevName) {
        window.server.presence.setName(name);
      }
    });

    return () => {
      if (presenceUnsubscriber) {
        presenceUnsubscriber();
        presenceUnsubscriber = null;
      }
      if (authUnsubscriber) {
        authUnsubscriber();
        authUnsubscriber = null;
      }
      listenersInitialized = false;
    };
  },

  // Computed selectors
  getUserCount: () => {
    return get().users.length;
  },
}));

// Selector hooks
export const useConnectedUsers = () =>
  usePresenceStore((state) => state.users);

export const useConnectedUserCount = () =>
  usePresenceStore((state) => state.users.length);
