import { create } from 'zustand';
import type { ServerSettings } from '@runhq/server-protocol';

interface ServerSettingsState {
  settings: ServerSettings | null;
  hydrate: (settings: ServerSettings | null | undefined) => void;
  patch: (partial: Partial<ServerSettings>) => void;
  clear: () => void;
}

export const useServerSettingsStore = create<ServerSettingsState>((set) => ({
  settings: null,
  hydrate: (settings) => set({ settings: settings ?? null }),
  patch: (partial) =>
    set((state) =>
      state.settings ? { settings: { ...state.settings, ...partial } } : state
    ),
  clear: () => set({ settings: null }),
}));
