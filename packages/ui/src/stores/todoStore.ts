import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { TaskPlacement, Todo, TodoStatus, TodoVisibility, TodoIndexEntry, ToolId } from '@runhq/server-protocol';
import { isStatusRegression, todoStatusLabel, toTodoIndexEntry } from '@runhq/server-protocol';
import { useChannelStore } from './channelStore';
import { useProjectStore } from './projectStore';
import { useUnreadStore } from './unreadStore';

/**
 * What the host is asked to confirm before a task loses a shipping fact.
 * `fromLabel`/`toLabel` are the resolved display labels ("Deployed → production",
 * "Done") so the prompt can name exactly what is being discarded.
 */
export interface StatusRegressionRequest {
  todoId: string;
  title: string;
  from: string;
  to: string;
  fromLabel: string;
  toLabel: string;
}

/** Host-supplied prompt. Resolves true to proceed, false to abandon the change. */
export type StatusRegressionConfirmer = (request: StatusRegressionRequest) => Promise<boolean>;

let _statusRegressionConfirmer: StatusRegressionConfirmer | null = null;

/**
 * Register the platform's confirmation prompt for a destructive status change —
 * a modal on web, an Alert on mobile. `updateTodo` calls it before writing a
 * status that would discard a shipping fact (see isStatusRegression): those
 * writes are permitted but irreversible, so they must be a deliberate choice
 * rather than a stray click on a status menu.
 *
 * With no confirmer registered the write still goes out UNconfirmed and the
 * server refuses it with a 409 — a host that forgets to wire this fails loudly
 * instead of quietly performing the destructive change.
 */
export function registerStatusRegressionConfirmer(confirmer: StatusRegressionConfirmer): void {
  _statusRegressionConfirmer = confirmer;
}

let listenersInitialized = false;
let unsubscribers: Array<() => void> = [];

/** Filters a list/page/search request is scoped by (one of the three). */
export type TodoScope = { projectId?: string; channelId?: string; serverId?: string; includeArchived?: boolean; lean?: boolean };

/** Rows per settled-history page and per search answer. */
export const TODO_PAGE_SIZE = 100;
export const TODO_SEARCH_LIMIT = 200;

interface TodoState {
  /**
   * The rows the UI renders: every active todo plus whatever settled history
   * and search hits have been paged in. A row is list-shaped until its body
   * is fetched (`description === undefined`; see ensureTodoBody).
   */
  todos: Map<string, Todo>;
  /**
   * Every todo the viewer can see, as index entries — counts and "what
   * exists" come from here. Null after a full (non-lean) hydration, where
   * the rows ARE everything.
   */
  todoIndex: Map<string, TodoIndexEntry> | null;
  /** Per channel: how much settled history is loaded vs how much the server has. */
  settledLoaded: Map<string, { loaded: number; total: number }>;
  isLoading: boolean;

  /**
   * Page-level "open the new-task modal" request, set by the Ctrl+Shift+K
   * shortcut (and any New-Task entry point that wants the modal over the
   * current view). A single `CreateTodoModal` is mounted at the page level —
   * exactly like `QuickTaskModal` for jobs — and renders whenever this is set,
   * so the modal opens above whatever tab is active instead of forcing a
   * navigation to the project's Todo tab.
   */
  createTaskRequest: { channelId: string; initialDescription: string } | null;
  requestCreateTask: (channelId: string, initialDescription?: string) => void;
  clearCreateTask: () => void;

  /**
   * Page-level "open the task detail modal" request. Set by any entry point that
   * wants to view a task WITHOUT leaving the current surface — chiefly a job's
   * "View Task" link, which used to navigate to the Todo tab (yanking the user
   * off the job) just to surface the modal. A single `ViewTaskModal` is mounted
   * at the page level (same host as `CreateTodoModal`) and renders whenever this
   * is set, so the task opens over whatever tab is active — the job stays put
   * behind it and closing simply returns to it, no navigation required.
   */
  viewTaskRequest: { todoId: string } | null;
  requestViewTask: (todoId: string) => void;
  clearViewTask: () => void;

  hydrateTodos: (todos: Todo[], todoIndex?: TodoIndexEntry[]) => void;
  fetchTodos: (filters?: TodoScope) => Promise<void>;
  /** Merge rows from the server (an event, a page, a search): a loaded body is never dropped by a list-shaped row. */
  upsertRows: (rows: Todo[]) => void;
  removeRow: (todoId: string) => void;
  /** Fetch the full row for a todo whose body has not been loaded; a no-op once it has. */
  ensureTodoBody: (todoId: string) => Promise<void>;
  /**
   * The next page of history for a scope, newest first, merged into the rows:
   * settled (done-or-beyond, cancelled) todos, or — `kind: 'archived'` — the
   * archived ones, which no hydration carries.
   */
  fetchSettledPage: (scope: TodoScope, offset: number, kind?: 'settled' | 'archived') => Promise<{ total: number }>;
  /** Server-side search over title + body; answers the matching ids and merges their rows. */
  searchTodos: (scope: TodoScope, q: string) => Promise<Set<string>>;
  /** How many todos a channel has — from the index when there is one. */
  getTodoCountByChannel: (channelId: string) => number;
  /** `origin`: the tool filing the task for the person, when one is (see `Todo.origin`). */
  createTodo: (data: TaskPlacement & { title?: string; description?: string; attachments?: Array<{ filename: string; mimeType: string }>; visibility?: TodoVisibility; useWorktree?: boolean; origin?: ToolId }) => Promise<string | null>;
  updateTodo: (todoId: string, updates: any) => Promise<void>;
  /** True once the server has deleted it; false when it refused or could not be reached. */
  deleteTodo: (todoId: string) => Promise<boolean>;
  toggleUpvote: (todoId: string) => Promise<void>;
  assignTodo: (todoId: string, agentId: string, jobId?: string) => Promise<void>;
  reorderTodos: (todoIds: string[]) => Promise<void>;
  clearAll: () => void;
  setupListeners: () => () => void;

  getTodo: (todoId: string) => Todo | undefined;
  getTodosByProject: (projectId: string) => Todo[];
  getTodosByChannel: (channelId: string) => Todo[];
}

/** A list-shaped row must not erase a body the store already holds. */
function mergeRow(existing: Todo | undefined, incoming: Todo): Todo {
  if (!existing || incoming.description !== undefined) return incoming;
  const { description, attachments, metadata } = existing;
  return { ...incoming, ...(description !== undefined ? { description } : {}), ...(attachments !== undefined ? { attachments } : {}), ...(metadata !== undefined ? { metadata } : {}) };
}

const bodyFetches = new Map<string, Promise<void>>();

export const useTodoStore = create<TodoState>()((set, get) => ({
  todos: new Map(),
  todoIndex: null,
  settledLoaded: new Map(),
  createTaskRequest: null,
  requestCreateTask: (channelId, initialDescription = '') =>
    set({ createTaskRequest: { channelId, initialDescription } }),
  clearCreateTask: () => set({ createTaskRequest: null }),

  viewTaskRequest: null,
  requestViewTask: (todoId) => set({ viewTaskRequest: { todoId } }),
  clearViewTask: () => set({ viewTaskRequest: null }),
  isLoading: false,

  hydrateTodos: (todos: Todo[], todoIndex?: TodoIndexEntry[]) => {
    const todoMap = new Map<string, Todo>();
    for (const t of todos) todoMap.set(t.id, t);
    set({ todos: todoMap, todoIndex: todoIndex ? new Map(todoIndex.map((e) => [e.id, e])) : null, settledLoaded: new Map(), isLoading: false });
  },

  fetchTodos: async (filters?) => {
    set({ isLoading: true });
    try {
      const todos = await window.server.todos.list(filters as any);
      get().upsertRows(todos);
      set({ isLoading: false });
    } catch (error) {
      console.error('[TodoStore] Failed to fetch todos:', error);
      set({ isLoading: false });
    }
  },

  upsertRows: (rows) => {
    if (rows.length === 0) return;
    set((state) => {
      const todos = new Map(state.todos);
      const todoIndex = state.todoIndex ? new Map(state.todoIndex) : null;
      for (const incoming of rows) {
        todos.set(incoming.id, mergeRow(todos.get(incoming.id), incoming));
        todoIndex?.set(incoming.id, toTodoIndexEntry(incoming));
      }
      return todoIndex ? { todos, todoIndex } : { todos };
    });
  },

  removeRow: (todoId) => {
    set((state) => {
      const todos = new Map(state.todos);
      todos.delete(todoId);
      if (!state.todoIndex) return { todos };
      const todoIndex = new Map(state.todoIndex);
      todoIndex.delete(todoId);
      return { todos, todoIndex };
    });
  },

  ensureTodoBody: async (todoId) => {
    const row = get().todos.get(todoId);
    if (row && row.description !== undefined) return;
    let inFlight = bodyFetches.get(todoId);
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const full = await window.server.todos.get(todoId);
          if (full) get().upsertRows([full]);
        } catch (error) {
          console.error('[TodoStore] Failed to load todo body:', error);
        } finally {
          bodyFetches.delete(todoId);
        }
      })();
      bodyFetches.set(todoId, inFlight);
    }
    await inFlight;
  },

  fetchSettledPage: async (scope, offset, kind = 'settled') => {
    const page = await window.server.todos.listPage({ ...scope, ...(kind === 'archived' ? { archived: true } : { settled: true }), limit: TODO_PAGE_SIZE, offset });
    get().upsertRows(page.todos);
    const key = `${kind}:${scope.channelId ?? scope.projectId ?? scope.serverId ?? ''}`;
    set((state) => {
      const settledLoaded = new Map(state.settledLoaded);
      settledLoaded.set(key, { loaded: offset + page.todos.length, total: page.total });
      return { settledLoaded };
    });
    return { total: page.total };
  },

  searchTodos: async (scope, q) => {
    const page = await window.server.todos.listPage({ ...scope, q, limit: TODO_SEARCH_LIMIT, offset: 0 });
    get().upsertRows(page.todos);
    return new Set(page.todos.map((t) => t.id));
  },

  getTodoCountByChannel: (channelId) => {
    const { todoIndex, todos } = get();
    let n = 0;
    if (todoIndex) { for (const e of todoIndex.values()) if (e.channelId === channelId) n++; }
    else { for (const t of todos.values()) if (t.channelId === channelId) n++; }
    return n;
  },

  createTodo: async (data) => {
    try {
      const todo = await window.server.todos.create(data as any);
      if (todo) {
        get().upsertRows([todo]);
        return todo.id;
      }
      return null;
    } catch (error) {
      console.error('[TodoStore] Failed to create todo:', error);
      return null;
    }
  },

  updateTodo: async (todoId, updates) => {
    // The row, not just the index entry: everything below — the regression
    // guard, the prompt's wording, the optimistic update and its rollback —
    // reads fields (`title`, `projectId`) only a row carries.
    //
    // A lean hydration keeps rows for the active todos and only the most
    // recent slice of settled history, so a SHIPPED ticket's row is routinely
    // absent — and absent is not "no such task". Treating it as one skipped the
    // guard entirely: the write went out unconfirmed, the server refused it as
    // a status regression, and the refusal was swallowed, so a status picker
    // (the job row's "Update Status" submenu reaches this with an id alone)
    // reported a change that never happened. Load the row and proceed.
    let prev = get().todos.get(todoId);
    if (!prev) {
      await get().ensureTodoBody(todoId);
      prev = get().todos.get(todoId);
    }

    // Moving a task backwards out of a shipped status (merged / deployed:<env>)
    // discards a fact the system observed, and no later deploy restores it — so
    // it is confirmed with the user rather than performed on a stray click. Done
    // here, at the one write every status picker on every surface funnels
    // through, so no picker can bypass it. Everything else — reopening,
    // cancelling, any forward move — is untouched.
    let payload = updates;
    if (prev && typeof updates.status === 'string' && updates.status !== prev.status) {
      const environments = prev.projectId
        ? (useProjectStore.getState().projects.get(prev.projectId)?.deployConfig?.environments ?? [])
        : [];
      if (isStatusRegression(prev.status, updates.status, environments)) {
        if (_statusRegressionConfirmer) {
          const confirmed = await _statusRegressionConfirmer({
            todoId,
            title: prev.title,
            from: prev.status,
            to: updates.status,
            fromLabel: todoStatusLabel(prev.status, environments),
            toLabel: todoStatusLabel(updates.status, environments),
          });
          // The user answered "no" — that IS the outcome, nothing to send.
          if (!confirmed) return;
          payload = { ...updates, confirmStatusRegression: true };
        } else {
          // No prompt wired: send it unconfirmed and let the server refuse, so a
          // host that forgot to register one fails visibly instead of silently
          // performing an irreversible change.
          console.error(
            '[TodoStore] No status-regression confirmer registered — the server will refuse this change. ' +
            'Call registerStatusRegressionConfirmer() during host setup.',
          );
        }
      }
    }

    // Optimistic update so the UI responds immediately
    if (prev) {
      set((state) => {
        const todos = new Map(state.todos);
        todos.set(todoId, { ...prev, ...updates });
        return { todos };
      });
    }
    try {
      const todo = await window.server.todos.update(todoId, payload);
      if (todo) {
        get().upsertRows([todo]);
      }
    } catch (error) {
      console.error('[TodoStore] Failed to update todo:', error);
      // Rollback optimistic update
      if (prev) {
        set((state) => {
          const todos = new Map(state.todos);
          todos.set(todoId, prev);
          return { todos };
        });
      }
    }
  },

  deleteTodo: async (todoId) => {
    try {
      const success = await window.server.todos.delete(todoId);
      if (success) get().removeRow(todoId);
      return !!success;
    } catch (error) {
      console.error('[TodoStore] Failed to delete todo:', error);
      return false;
    }
  },

  toggleUpvote: async (todoId) => {
    try {
      const todo = await window.server.todos.toggleUpvote(todoId);
      if (todo) {
        get().upsertRows([todo]);
      }
    } catch (error) {
      console.error('[TodoStore] Failed to toggle upvote:', error);
    }
  },

  assignTodo: async (todoId, agentId, jobId?) => {
    try {
      const todo = await window.server.todos.assign(todoId, agentId, jobId);
      if (todo) {
        get().upsertRows([todo]);
      }
    } catch (error) {
      console.error('[TodoStore] Failed to assign todo:', error);
    }
  },

  reorderTodos: async (todoIds) => {
    try {
      await window.server.todos.reorder(todoIds);
      // Optimistically update sortOrder locally
      set((state) => {
        const todos = new Map(state.todos);
        todoIds.forEach((id, i) => {
          const todo = todos.get(id);
          if (todo) todos.set(id, { ...todo, sortOrder: i });
        });
        return { todos };
      });
    } catch (error) {
      console.error('[TodoStore] Failed to reorder todos:', error);
    }
  },

  clearAll: () => {
    unsubscribers.forEach(u => u());
    unsubscribers = [];
    listenersInitialized = false;
    bodyFetches.clear();
    set({ todos: new Map(), todoIndex: null, settledLoaded: new Map(), isLoading: false });
  },

  setupListeners: () => {
    if (listenersInitialized) return () => {};
    listenersInitialized = true;
    unsubscribers.forEach(u => u());
    unsubscribers = [];

    unsubscribers.push(window.server.todos.onCreated((data: any) => {
      const todo = data.todo || data;
      get().upsertRows([todo]);
      // If the user is currently viewing this todo's channel, keep lastSeen in sync
      // so switching away doesn't show a false unread badge
      if (todo.channelId === useChannelStore.getState().selectedChannelId) {
        useUnreadStore.getState().markAsRead(todo.channelId, get().getTodoCountByChannel(todo.channelId));
      }
    }));

    unsubscribers.push(window.server.todos.onUpdated((data: any) => {
      const todo = data.todo || data;
      get().upsertRows([todo]);
    }));

    unsubscribers.push(window.server.todos.onDeleted((data: any) => {
      const todoId = data.todoId || data.id || data;
      // Capture channelId before deleting so we can update unread counts
      const channelId = get().todos.get(todoId)?.channelId ?? get().todoIndex?.get(todoId)?.channelId;
      get().removeRow(todoId);
      if (channelId && channelId === useChannelStore.getState().selectedChannelId) {
        useUnreadStore.getState().markAsRead(channelId, get().getTodoCountByChannel(channelId));
      }
    }));

    return () => {
      unsubscribers.forEach(u => u());
      unsubscribers = [];
      listenersInitialized = false;
    };
  },

  getTodo: (todoId) => get().todos.get(todoId),
  getTodosByProject: (projectId) => {
    return Array.from(get().todos.values())
      .filter(t => t.projectId === projectId)
      .sort((a, b) => b.upvotes - a.upvotes);
  },
  getTodosByChannel: (channelId) => {
    return Array.from(get().todos.values())
      .filter(t => t.channelId === channelId)
      .sort((a, b) => b.upvotes - a.upvotes);
  },
}));

export const useTodo = (todoId: string) =>
  useTodoStore((state) => state.todos.get(todoId));

/**
 * A todo's lifecycle status — for EVERY todo the viewer can see, not only the
 * ones whose row is loaded.
 *
 * `todos` holds rows: every active todo plus whatever settled history has been
 * hydrated or paged in. Settled history is deliberately bounded, so a finished
 * ticket old enough to have fallen out of that slice is present only as a
 * `todoIndex` entry — which carries its status all the same, precisely so
 * counts and status-derived UI do not have to page a row in to ask.
 *
 * Anything that renders a todo's STAGE (rather than its content) must read it
 * from here. Reaching for `useTodo(id)?.status` answers `undefined` for exactly
 * those older tickets, and a caller that reads `undefined` as "no ticket"
 * silently reports a stale stage — the job row drew "PR merged" for tickets a
 * deploy had long since promoted, because the promotion moved the ticket, and
 * the row was no longer looking at the ticket.
 *
 * Null means neither source knows the todo: it is not visible, or not yet
 * hydrated.
 */
export function selectTodoStatus(
  state: Pick<TodoState, 'todos' | 'todoIndex'>,
  todoId: string,
): TodoStatus | null {
  return state.todos.get(todoId)?.status ?? state.todoIndex?.get(todoId)?.status ?? null;
}

export const useTodoStatus = (todoId: string): TodoStatus | null =>
  useTodoStore((state) => selectTodoStatus(state, todoId));

export const useTodosByProject = (projectId: string) =>
  useTodoStore((state) =>
    Array.from(state.todos.values())
      .filter(t => t.projectId === projectId)
      .sort((a, b) => b.upvotes - a.upvotes)
  );

// `useShallow` makes this re-render the consumer ONLY when the channel's todo
// set actually changes (shallow array compare). Without it the selector
// returned a fresh array on every store mutation — including ones unrelated to
// this channel — forcing TodoView (and its derived sort/filter/render of every
// row) to recompute on every WS event. That was a primary driver of the
// job-creation main-thread freeze.
export const useTodosByChannel = (channelId: string) =>
  useTodoStore(
    useShallow((state) =>
      Array.from(state.todos.values())
        .filter(t => t.channelId === channelId),
    ),
  );

/** Returns a stable comma-separated string of active (non-archived, non-deleted) todo IDs for a channel. */
export const useActiveTodoIdsKey = (channelId: string) =>
  useTodoStore((state) => {
    const ids: string[] = [];
    for (const t of state.todos.values()) {
      if (t.channelId === channelId && !t.isArchived && !t.isDeleted) ids.push(t.id);
    }
    return ids.sort().join(',');
  });

/** Pure: todos whose channelId ∈ channelIds, merged. Empty list → []. */
export function selectTodosByChannels(todos: Map<string, Todo>, channelIds: string[]): Todo[] {
  if (channelIds.length === 0) return [];
  const set = new Set(channelIds);
  return Array.from(todos.values()).filter((t) => set.has(t.channelId));
}

/** Pure: stable sorted comma-joined key of ACTIVE (non-archived, non-deleted) todo ids in channelIds. */
export function selectActiveTodoIdsKeyMulti(todos: Map<string, Todo>, channelIds: string[]): string {
  const set = new Set(channelIds);
  const ids: string[] = [];
  for (const t of todos.values()) {
    if (set.has(t.channelId) && !t.isArchived && !t.isDeleted) ids.push(t.id);
  }
  return ids.sort().join(',');
}

/**
 * Merge todos across multiple channels (used by the Todo-tab "All" view).
 * `useShallow` keeps the consumer from re-rendering on unrelated store writes.
 * `channelIds` should be referentially stable (memoize at the call site).
 */
export const useTodosByChannels = (channelIds: string[]) =>
  useTodoStore(useShallow((state) => selectTodosByChannels(state.todos, channelIds)));

/**
 * The index entries of every todo in these channels — null after a full
 * hydration (no index: the rows are everything). Shallow-compared, so only a
 * change to that set re-renders the consumer.
 */
export const useTodoIndexByChannels = (channelIds: string[]) =>
  useTodoStore(useShallow((state) => {
    if (!state.todoIndex) return null;
    const set = new Set(channelIds);
    const out: TodoIndexEntry[] = [];
    for (const e of state.todoIndex.values()) if (set.has(e.channelId)) out.push(e);
    return out;
  }));

/** Stable comma-separated key of active (non-archived, non-deleted) todo IDs across channels. */
export const useActiveTodoIdsKeyMulti = (channelIds: string[]) =>
  useTodoStore((state) => selectActiveTodoIdsKeyMulti(state.todos, channelIds));
