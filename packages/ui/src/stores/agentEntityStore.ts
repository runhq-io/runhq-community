import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { AgentEntity } from '@runhq/server-protocol';
import { useConnectionStore } from './connectionStore';
import { platform } from '../platform';

let listenersInitialized = false;
let unsubscribers: Array<() => void> = [];

interface AgentEntityState {
  entities: Map<string, AgentEntity>;
  selectedAgentEntityId: string | null;
  isLoading: boolean;

  hydrateEntities: (entities: AgentEntity[]) => void;
  fetchEntities: (serverId?: string) => Promise<void>;
  createEntity: (data: any) => Promise<string | null>;
  updateEntity: (entityId: string, updates: any) => Promise<void>;
  reorderEntities: (entityIds: string[]) => Promise<void>;
  deleteEntity: (entityId: string) => Promise<void>;
  cloneEntity: (entityId: string) => Promise<string | null>;
  selectAgentEntity: (entityId: string | null) => void;
  clearAll: () => void;
  setupListeners: () => () => void;

  getEntity: (entityId: string) => AgentEntity | undefined;
  getEntityList: () => AgentEntity[];
}

export const useAgentEntityStore = create<AgentEntityState>()((set, get) => ({
  entities: new Map(),
  selectedAgentEntityId: null,
  isLoading: false,

  hydrateEntities: (entities: AgentEntity[]) => {
    const entityMap = new Map<string, AgentEntity>();
    for (const e of entities) entityMap.set(e.id, e);
    set({ entities: entityMap, isLoading: false });
  },

  fetchEntities: async (serverId?) => {
    set({ isLoading: true });
    try {
      const entities = await window.server.agentEntities.list(serverId);
      const entityMap = new Map<string, AgentEntity>();
      for (const e of entities) entityMap.set(e.id, e);
      set({ entities: entityMap, isLoading: false });
    } catch (error) {
      console.error('[AgentEntityStore] Failed to fetch entities:', error);
      set({ isLoading: false });
    }
  },

  // Throws when the workspace refuses or fails the create (e.g. 403 without
  // manage_agent), so the dialog that asked can say why instead of closing as
  // if it worked. Null = no workspace connected.
  createEntity: async (data) => {
    const entity = await window.server.agentEntities.create(data);
    if (!entity) return null;
    set((state) => {
      const entities = new Map(state.entities);
      entities.set(entity.id, entity);
      return { entities };
    });
    return entity.id;
  },

  // Throws when the workspace refuses or fails the update (e.g. 403 without
  // manage_agent): every caller says "Saved" once this resolves, so a refusal
  // must reach it rather than read as success.
  updateEntity: async (entityId, updates) => {
    const entity = await window.server.agentEntities.update(entityId, updates);
    if (entity) {
      set((state) => {
        const entities = new Map(state.entities);
        entities.set(entity.id, entity);
        return { entities };
      });
    }
  },

  reorderEntities: async (entityIds: string[]) => {
    // Optimistic update
    set((state) => {
      const entities = new Map(state.entities);
      entityIds.forEach((id, index) => {
        const entity = entities.get(id);
        if (entity) entities.set(id, { ...entity, sortOrder: index });
      });
      return { entities };
    });
    // Persist each sortOrder update
    try {
      await Promise.all(entityIds.map((id, index) =>
        window.server.agentEntities.update(id, { sortOrder: index })
      ));
    } catch (err) {
      console.error('[AgentEntityStore] Failed to reorder entities:', err);
    }
  },

  deleteEntity: async (entityId) => {
    try {
      const success = await window.server.agentEntities.delete(entityId);
      if (success) {
        set((state) => {
          const entities = new Map(state.entities);
          entities.delete(entityId);
          return { entities };
        });
      }
    } catch (error) {
      console.error('[AgentEntityStore] Failed to delete entity:', error);
    }
  },

  cloneEntity: async (entityId): Promise<string | null> => {
    try {
      const entity = await window.server.agentEntities.clone(entityId);
      if (!entity) return null;
      set((state) => {
        const entities = new Map(state.entities);
        entities.set(entity.id, entity);
        return { entities };
      });
      return entity.id;
    } catch (error) {
      console.error('[AgentEntityStore] Failed to clone entity:', error);
      throw error;
    }
  },

  selectAgentEntity: (entityId) => {
    set({ selectedAgentEntityId: entityId });
    if (entityId) {
      const sid = useConnectionStore.getState().serverId;
      if (sid) {
        // Fire-and-forget: "last view" is a cross-session convenience; in-memory
        // state is the source of truth and we don't await on user interaction.
        void platform()
          .storage.set(`runhq:last-view:${sid}`, JSON.stringify({ type: 'agent', id: entityId }))
          .catch(() => {});
      }
    }
  },

  clearAll: () => {
    unsubscribers.forEach(u => u());
    unsubscribers = [];
    listenersInitialized = false;
    set({ entities: new Map(), selectedAgentEntityId: null, isLoading: false });
  },

  setupListeners: () => {
    if (listenersInitialized) return () => {};
    listenersInitialized = true;
    unsubscribers.forEach(u => u());
    unsubscribers = [];

    unsubscribers.push(window.server.agentEntities.onCreated((data: any) => {
      const entity = data.entity || data;
      set((state) => {
        const entities = new Map(state.entities);
        entities.set(entity.id, entity);
        return { entities };
      });
    }));

    unsubscribers.push(window.server.agentEntities.onUpdated((data: any) => {
      const entity = data.entity || data;
      set((state) => {
        const entities = new Map(state.entities);
        entities.set(entity.id, entity);
        return { entities };
      });
    }));

    unsubscribers.push(window.server.agentEntities.onDeleted((data: any) => {
      const entityId = data.entityId || data.id || data;
      set((state) => {
        const entities = new Map(state.entities);
        entities.delete(entityId);
        return { entities };
      });
    }));

    return () => {
      unsubscribers.forEach(u => u());
      unsubscribers = [];
      listenersInitialized = false;
    };
  },

  getEntity: (entityId) => get().entities.get(entityId),
  getEntityList: () => Array.from(get().entities.values()).sort((a, b) => a.sortOrder - b.sortOrder),
}));

export const useAgentEntity = (entityId: string) =>
  useAgentEntityStore((state) => state.entities.get(entityId));

// Shallow-compared so a store change that leaves the entities untouched does
// not hand every subscriber a new array (see useJobsByProject).
export const useAgentEntityList = () =>
  useAgentEntityStore(useShallow((state) => Array.from(state.entities.values()).sort((a, b) => a.sortOrder - b.sortOrder)));
