/**
 * Category Store - Unified sidebar organization for agents + channels
 *
 * Replaces groupStore.ts. Categories contain both agents and channels.
 * No local persistence - all state comes from the server.
 */

import { create } from 'zustand';
import type { Category } from '@runhq/server-protocol';
import { platform } from '../platform';

// Module-level flag to prevent setting up listeners multiple times
let listenersInitialized = false;

// Store unsubscribe functions for cleanup
let categoryUnsubscribers: Array<() => void> = [];

// Platform-storage key for persisted collapse state
const COLLAPSED_KEY = 'runhq:collapsedCategories';

function persistCollapsedState(collapsed: Set<string>) {
  // Fire-and-forget: persistence is a cross-session convenience.
  void platform()
    .storage.set(COLLAPSED_KEY, JSON.stringify([...collapsed]))
    .catch(() => {});
}

interface CategoryState {
  // State
  categories: Map<string, Category>;
  collapsedCategories: Set<string>;
  isLoading: boolean;

  // Actions
  hydrateCategories: (categories: Category[]) => void;
  /** Read persisted collapsed state from Platform.Storage. Idempotent. */
  hydrateCollapsedFromStorage: () => Promise<void>;
  fetchCategories: (filters?: { serverId?: string }) => Promise<void>;
  createCategory: (name: string, serverId?: string) => Promise<string | null>;
  updateCategory: (categoryId: string, updates: Partial<Category>) => Promise<void>;
  deleteCategory: (categoryId: string) => Promise<void>;
  toggleCollapsed: (categoryId: string) => void;
  setEntityCategory: (entityType: 'agent' | 'channel', entityId: string, categoryId: string | null) => Promise<void>;
  clearAll: () => void;
  setupCategoryListeners: () => () => void;

  // Computed selectors
  getCategory: (categoryId: string) => Category | undefined;
  getCategoryList: () => Category[];
  isCollapsed: (categoryId: string) => boolean;
}

export const useCategoryStore = create<CategoryState>()((set, get) => ({
  // Initial state — collapsedCategories starts empty; call
  // hydrateCollapsedFromStorage() at boot to load the persisted set.
  categories: new Map(),
  collapsedCategories: new Set(),
  isLoading: false,

  hydrateCollapsedFromStorage: async () => {
    try {
      const stored = await platform().storage.get(COLLAPSED_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) set({ collapsedCategories: new Set(parsed) });
      }
    } catch {
      // Ignore corrupt JSON / unavailable storage; default empty Set stands.
    }
  },

  hydrateCategories: (categories: Category[]) => {
    const categoryMap = new Map<string, Category>();
    for (const cat of categories) {
      categoryMap.set(cat.id, cat);
    }
    set({ categories: categoryMap, isLoading: false });
  },

  fetchCategories: async (filters) => {
    set({ isLoading: true });
    try {
      const categories = await window.server.categories.list(filters?.serverId);
      const categoryMap = new Map<string, Category>();
      for (const cat of categories) {
        categoryMap.set(cat.id, cat);
      }
      set({ categories: categoryMap, isLoading: false });
    } catch (error) {
      console.error('[CategoryStore] Failed to fetch categories:', error);
      set({ isLoading: false });
    }
  },

  createCategory: async (name, serverId?) => {
    try {
      const cat = await window.server.categories.create({ name, serverId: serverId || '' });
      if (cat) {
        set((state) => {
          const categories = new Map(state.categories);
          categories.set(cat.id, cat);
          return { categories };
        });
        return cat.id;
      }
      return null;
    } catch (error) {
      console.error('[CategoryStore] Failed to create category:', error);
      return null;
    }
  },

  toggleCollapsed: (categoryId) => {
    set((state) => {
      const collapsedCategories = new Set(state.collapsedCategories);
      if (collapsedCategories.has(categoryId)) {
        collapsedCategories.delete(categoryId);
      } else {
        collapsedCategories.add(categoryId);
      }
      persistCollapsedState(collapsedCategories);
      return { collapsedCategories };
    });
  },

  setEntityCategory: async (entityType, entityId, categoryId) => {
    try {
      if (entityType === 'agent') {
        await window.server.agents.update(entityId, { categoryId: categoryId ?? undefined });
      } else {
        await window.server.chat.updateChannel(entityId, { categoryId: categoryId ?? null });
      }
    } catch (error) {
      console.error(`[CategoryStore] Failed to set ${entityType} category:`, error);
    }
  },

  updateCategory: async (categoryId, updates) => {
    try {
      const cat = await window.server.categories.update(categoryId, updates);
      if (cat) {
        set((state) => {
          const categories = new Map(state.categories);
          categories.set(cat.id, cat);
          return { categories };
        });
      }
    } catch (error) {
      console.error('[CategoryStore] Failed to update category:', error);
    }
  },

  deleteCategory: async (categoryId) => {
    try {
      const success = await window.server.categories.delete(categoryId);
      if (success) {
        set((state) => {
          const categories = new Map(state.categories);
          categories.delete(categoryId);
          return { categories };
        });
      }
    } catch (error) {
      console.error('[CategoryStore] Failed to delete category:', error);
    }
  },

  clearAll: () => {
    categoryUnsubscribers.forEach(unsub => unsub());
    categoryUnsubscribers = [];
    listenersInitialized = false;
    set({ categories: new Map(), isLoading: false });
  },

  setupCategoryListeners: () => {
    if (listenersInitialized) return () => {};
    listenersInitialized = true;

    categoryUnsubscribers.forEach(unsub => unsub());
    categoryUnsubscribers = [];

    categoryUnsubscribers.push(window.server.categories.onCreated((data: any) => {
      const cat = data.category || data;
      console.log('[CategoryStore] Category created:', cat.id);
      set((state) => {
        const categories = new Map(state.categories);
        categories.set(cat.id, cat);
        return { categories };
      });
    }));

    categoryUnsubscribers.push(window.server.categories.onUpdated((data: any) => {
      const cat = data.category || data;
      console.log('[CategoryStore] Category updated:', cat.id);
      set((state) => {
        const categories = new Map(state.categories);
        categories.set(cat.id, cat);
        return { categories };
      });
    }));

    categoryUnsubscribers.push(window.server.categories.onDeleted((data: any) => {
      const categoryId = data.categoryId || data;
      console.log('[CategoryStore] Category deleted:', categoryId);
      set((state) => {
        const categories = new Map(state.categories);
        categories.delete(categoryId);
        return { categories };
      });
    }));

    return () => {
      categoryUnsubscribers.forEach(unsub => unsub());
      categoryUnsubscribers = [];
      listenersInitialized = false;
    };
  },

  // Computed selectors
  getCategory: (categoryId: string) => get().categories.get(categoryId),
  getCategoryList: () => Array.from(get().categories.values()).sort((a, b) => a.sortOrder - b.sortOrder),
  isCollapsed: (categoryId: string) => get().collapsedCategories.has(categoryId),
}));

// Selector hooks for proper React reactivity
export const useCategory = (categoryId: string) =>
  useCategoryStore((state) => state.categories.get(categoryId));

export const useCategoriesMap = () =>
  useCategoryStore((state) => state.categories);

export const useCollapsedCategories = () =>
  useCategoryStore((state) => state.collapsedCategories);

export const useCategoryList = () =>
  useCategoryStore((state) => Array.from(state.categories.values()).sort((a, b) => a.sortOrder - b.sortOrder));
