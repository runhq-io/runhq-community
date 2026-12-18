/**
 * REGRESSION TESTS: Ctrl+Shift+K opening the create modal in the wrong project
 *
 * User report: "it doesn't matter where I am. when I pressed ctrl+shift+k it
 * opened for marketing project."
 *
 * Two real defects, both reproduced here:
 *
 *   1. Session views set only `selectedJobId`; channel and project are cleared.
 *      The old handler never read `selectedJobId`, so project resolution
 *      returned null.
 *
 *   2. When resolution returned null the old handler fell through to "pick
 *      the first todo channel in the channels Map." Map iteration is
 *      insertion order, so whichever todo channel hydrated first won — in
 *      the affected workspace, that was Marketing's. Triggered from session
 *      views, server-level channels (no project), and fresh app loads alike,
 *      so the shortcut misbehaved no matter where it was pressed.
 */
import { describe, it, expect } from 'vitest';
import type { Channel, Job } from '@runhq/server-protocol';
import {
  resolveProjectIdForShortcut,
  findTodoChannelForProject,
  buildProjectJobNavOrder,
  resolveJobActionShortcut,
  resolveChatDockShortcut,
  resolveJobCycleShortcut,
  isArchiveJobShortcut,
  type ShortcutKeyEvent,
} from './Layout.shortcut-helpers';

const ch = (over: Partial<Channel>): Channel =>
  ({
    id: 'c',
    serverId: 's',
    name: 'c',
    description: null,
    type: 'chat',
    enabledFeatures: [],
    previewUrl: null,
    isPrivate: false,
    projectId: null,
    categoryId: null,
    sortOrder: 0,
    createdBy: null,
    createdByName: null,
    createdAt: '',
    updatedAt: '',
    agentConfig: null,
    agentRuntime: null,
    todoConfig: null,
    ...over,
  }) as Channel;

const job = (over: Partial<Job>): Job =>
  ({
    id: 'j',
    serverId: 's',
    projectId: '',
    agentId: 'a',
    status: 'idle',
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }) as Job;

describe('resolveProjectIdForShortcut', () => {
  const channels = new Map<string, Channel>([
    ['ch-runhq-chat', ch({ id: 'ch-runhq-chat', name: 'general', projectId: 'p-runhq' })],
    ['ch-marketing-chat', ch({ id: 'ch-marketing-chat', name: 'general', projectId: 'p-marketing' })],
  ]);
  const getJob = (id: string): Job | undefined =>
    id === 'j-runhq' ? job({ id: 'j-runhq', projectId: 'p-runhq' }) : undefined;

  it('explicit project selection wins', () => {
    const result = resolveProjectIdForShortcut({
      selectedProjectId: 'p-runhq',
      selectedChannelId: 'ch-marketing-chat',
      selectedJobId: 'j-runhq',
      channels,
      getJob,
    });
    expect(result).toBe('p-runhq');
  });

  it("falls back to selected channel's project when no project is selected", () => {
    const result = resolveProjectIdForShortcut({
      selectedProjectId: null,
      selectedChannelId: 'ch-runhq-chat',
      selectedJobId: null,
      channels,
      getJob,
    });
    expect(result).toBe('p-runhq');
  });

  it("falls back to selected job's project on a session view (channel & project cleared)", () => {
    // This is the screenshot scenario: user opens a session, sidebar's
    // onSelectJob clears selectedChannelId/selectedProjectId and only sets
    // selectedJobId. The shortcut MUST still resolve to the job's project.
    const result = resolveProjectIdForShortcut({
      selectedProjectId: null,
      selectedChannelId: null,
      selectedJobId: 'j-runhq',
      channels,
      getJob,
    });
    expect(result).toBe('p-runhq');
  });

  it('returns null when no context is available — caller must no-op', () => {
    // The previous implementation returned a "first todo channel in Map order"
    // here, which is what dumped tasks into Marketing. The contract is now
    // explicit: no project context = null = caller does nothing.
    const result = resolveProjectIdForShortcut({
      selectedProjectId: null,
      selectedChannelId: null,
      selectedJobId: null,
      channels,
      getJob,
    });
    expect(result).toBeNull();
  });

  it('returns null when the selected channel has no project (server-level channel)', () => {
    const channelsWithRoot = new Map<string, Channel>([
      ['ch-root', ch({ id: 'ch-root', name: 'announcements', projectId: null, categoryId: null })],
    ]);
    const result = resolveProjectIdForShortcut({
      selectedProjectId: null,
      selectedChannelId: 'ch-root',
      selectedJobId: null,
      channels: channelsWithRoot,
      getJob,
    });
    expect(result).toBeNull();
  });

  it('honors deprecated categoryId on a channel as a project link', () => {
    const channelsLegacy = new Map<string, Channel>([
      ['ch-legacy', ch({ id: 'ch-legacy', name: 'general', projectId: null, categoryId: 'p-runhq' })],
    ]);
    const result = resolveProjectIdForShortcut({
      selectedProjectId: null,
      selectedChannelId: 'ch-legacy',
      selectedJobId: null,
      channels: channelsLegacy,
      getJob,
    });
    expect(result).toBe('p-runhq');
  });
});

describe('findTodoChannelForProject', () => {
  it('finds the matching todo channel by projectId', () => {
    const channels = new Map<string, Channel>([
      // Marketing first in insertion order — this is precisely the order that
      // made the old fallback pick the wrong channel. The helper must NOT
      // pick Marketing when the requested projectId is RunHQ's.
      ['ch-marketing-todo', ch({ id: 'ch-marketing-todo', name: 'todo', type: 'todo', projectId: 'p-marketing' })],
      ['ch-runhq-todo', ch({ id: 'ch-runhq-todo', name: 'todo', type: 'todo', projectId: 'p-runhq' })],
    ]);
    expect(findTodoChannelForProject(channels, 'p-runhq')).toBe('ch-runhq-todo');
  });

  it('matches deprecated categoryId on todo channels', () => {
    const channels = new Map<string, Channel>([
      ['ch-legacy-todo', ch({ id: 'ch-legacy-todo', name: 'todo', type: 'todo', projectId: null, categoryId: 'p-runhq' })],
    ]);
    expect(findTodoChannelForProject(channels, 'p-runhq')).toBe('ch-legacy-todo');
  });

  it("treats name='todo' chat channels as todo channels (legacy data)", () => {
    const channels = new Map<string, Channel>([
      ['ch-legacy-todo', ch({ id: 'ch-legacy-todo', name: 'todo', type: 'chat', projectId: 'p-runhq' })],
    ]);
    expect(findTodoChannelForProject(channels, 'p-runhq')).toBe('ch-legacy-todo');
  });

  it('returns null when the project has no todo channel', () => {
    const channels = new Map<string, Channel>([
      ['ch-marketing-todo', ch({ id: 'ch-marketing-todo', name: 'todo', type: 'todo', projectId: 'p-marketing' })],
    ]);
    expect(findTodoChannelForProject(channels, 'p-runhq')).toBeNull();
  });
});

/*
 * Ctrl+Shift+K no longer navigates at all. The new-task modal was promoted to a
 * page-level overlay (CreateTodoModal, mounted in ServerPage) driven by
 * todoStore.createTaskRequest, so the shortcut just opens the modal over the
 * current tab — it does NOT switch to the Todo tab. The old desktop/mobile
 * navigation helper (navigateToNewTaskTarget) was removed along with its tests;
 * the request-flag behavior is covered by todoStore.create-task-request.test.ts.
 */

/**
 * REGRESSION TESTS: Ctrl+Shift+Up/Down "breaks the page" in the navbar Jobs tab
 *
 * User report: "ctrl+shift+up/down is broken. when I press that while I'm in
 * jobs tab, it breaks the page."
 *
 * Root cause: the desktop redesign moved navigation to the top project navbar,
 * where content is routed by `selectedProjectId` + the active tab + the
 * selected job (NOT by selectedChannelId/currentPage). The shortcut still ran
 * the legacy sidebar handler, which cleared `selectedProjectId` and navigated
 * by channel/currentPage — so on desktop it stranded the shell on an infinite
 * loader (project select branch) or mounted a stray channel (channel branch).
 *
 * The fix cycles the CURRENT project's jobs only — the exact list the Jobs-tab
 * `JobsSidebar` shows (jobs sorted then regrouped by owner) — selected via the
 * navbar's own model, never touching the project selection.
 */
describe('buildProjectJobNavOrder', () => {
  const currentUserId = 'u-me';
  const names: Record<string, string> = {
    'u-me': 'Me',
    'u-alice': 'Alice',
    'u-bob': 'Bob',
  };
  const resolveName = (id: string): string | null => names[id] ?? null;

  it('orders the project\'s jobs by owner group (me → others A–Z → System), matching JobsSidebar', () => {
    const jobs = new Map<string, Job>([
      ['jBob', job({ id: 'jBob', projectId: 'p1', ownerUserId: 'u-bob', sortOrder: 0 })],
      ['jMe', job({ id: 'jMe', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 1 })],
      ['jAlice', job({ id: 'jAlice', projectId: 'p1', ownerUserId: 'u-alice', sortOrder: 2 })],
      ['jSystem', job({ id: 'jSystem', projectId: 'p1', ownerUserId: null, sortOrder: 3 })],
    ]);

    expect(
      buildProjectJobNavOrder({ projectId: 'p1', jobs, selectedJobId: null, currentUserId, resolveName }),
    ).toEqual(['jMe', 'jAlice', 'jBob', 'jSystem']);
  });

  it('includes ONLY the requested project\'s jobs (selection must not leak across projects)', () => {
    const jobs = new Map<string, Job>([
      ['jP1', job({ id: 'jP1', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 0 })],
      ['jP2', job({ id: 'jP2', projectId: 'p2', ownerUserId: 'u-me', sortOrder: 0 })],
    ]);

    expect(
      buildProjectJobNavOrder({ projectId: 'p1', jobs, selectedJobId: null, currentUserId, resolveName }),
    ).toEqual(['jP1']);
  });

  it('returns an empty list when the project has no jobs (caller no-ops)', () => {
    const jobs = new Map<string, Job>([
      ['jP2', job({ id: 'jP2', projectId: 'p2', ownerUserId: 'u-me', sortOrder: 0 })],
    ]);

    expect(
      buildProjectJobNavOrder({ projectId: 'p1', jobs, selectedJobId: null, currentUserId, resolveName }),
    ).toEqual([]);
  });

  it('breaks sortOrder ties by newest-first createdAt, matching useJobsByProject', () => {
    const jobs = new Map<string, Job>([
      ['jOld', job({ id: 'jOld', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 0, createdAt: 100 })],
      ['jNew', job({ id: 'jNew', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 0, createdAt: 200 })],
    ]);

    expect(
      buildProjectJobNavOrder({ projectId: 'p1', jobs, selectedJobId: null, currentUserId, resolveName }),
    ).toEqual(['jNew', 'jOld']);
  });

  // Regression: Ctrl+Shift+Down from a live job cycled into archived jobs.
  // The store holds archived rows once the sidebar's Archived
  // section (or a search, or a deep link) has fetched them, and the Jobs list
  // hides them — so the cycle must too.
  it('skips archived jobs the store holds but the Jobs list does not show', () => {
    const jobs = new Map<string, Job>([
      ['jA', job({ id: 'jA', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 0 })],
      ['jArch', job({ id: 'jArch', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 1, archivedAt: 500 })],
      ['jB', job({ id: 'jB', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 2 })],
    ]);

    expect(
      buildProjectJobNavOrder({ projectId: 'p1', jobs, selectedJobId: 'jA', currentUserId, resolveName }),
    ).toEqual(['jA', 'jB']);
  });

  it('keeps the SELECTED archived job in place, as the Jobs list does, so the cycle can leave it', () => {
    const jobs = new Map<string, Job>([
      ['jA', job({ id: 'jA', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 0 })],
      ['jArch', job({ id: 'jArch', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 1, archivedAt: 500 })],
      ['jOther', job({ id: 'jOther', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 2, archivedAt: 600 })],
      ['jB', job({ id: 'jB', projectId: 'p1', ownerUserId: 'u-me', sortOrder: 3 })],
    ]);

    expect(
      buildProjectJobNavOrder({ projectId: 'p1', jobs, selectedJobId: 'jArch', currentUserId, resolveName }),
    ).toEqual(['jA', 'jArch', 'jB']);
  });
});

/**
 * Ctrl+Shift+R (run) / Ctrl+Shift+M (merge) shortcut resolution. Guards the two
 * halves that matter: (1) only Ctrl+Shift+{R,M} with no Alt/Meta triggers it, and
 * (2) it returns an action ONLY when the selected job's gate says the action is
 * available — so the caller leaves the native browser shortcut alone otherwise.
 */
describe('resolveJobCycleShortcut', () => {
  const key = (k: string, over: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent => ({
    ctrlKey: false,
    shiftKey: false,
    altKey: true,
    metaKey: false,
    key: k,
    ...over,
  });

  it('steps up on Alt+Up and down on Alt+Down', () => {
    expect(resolveJobCycleShortcut(key('ArrowUp'))).toBe(-1);
    expect(resolveJobCycleShortcut(key('ArrowDown'))).toBe(1);
  });

  // Ctrl+Shift+arrows is text selection on Windows/Linux — the chord that used
  // to cycle jobs, and the reason it moved to Alt.
  it('ignores Ctrl+Shift+Up/Down', () => {
    expect(resolveJobCycleShortcut(key('ArrowUp', { altKey: false, ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(resolveJobCycleShortcut(key('ArrowDown', { altKey: false, ctrlKey: true, shiftKey: true }))).toBeNull();
  });

  it('ignores Alt with any other modifier, and other keys', () => {
    expect(resolveJobCycleShortcut(key('ArrowUp', { shiftKey: true }))).toBeNull();
    expect(resolveJobCycleShortcut(key('ArrowUp', { ctrlKey: true }))).toBeNull();
    expect(resolveJobCycleShortcut(key('ArrowUp', { metaKey: true }))).toBeNull();
    expect(resolveJobCycleShortcut(key('ArrowLeft'))).toBeNull();
    expect(resolveJobCycleShortcut(key('ArrowUp', { altKey: false }))).toBeNull();
  });
});

describe('resolveJobActionShortcut', () => {
  const key = (k: string, over: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent => ({
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
    key: k,
    ...over,
  });

  it('resolves Ctrl+Shift+R to a run when the job has a runnable gate', () => {
    expect(
      resolveJobActionShortcut({
        event: key('r'),
        selectedJobId: 'job1',
        runGate: { triggerNodeId: 't1', busy: false },
        mergeGate: undefined,
      }),
    ).toEqual({ type: 'run', jobId: 'job1' });
  });

  it('accepts an uppercase key (Shift often yields "R")', () => {
    expect(
      resolveJobActionShortcut({
        event: key('R'),
        selectedJobId: 'job1',
        runGate: { triggerNodeId: 't1', busy: false },
        mergeGate: undefined,
      }),
    ).toEqual({ type: 'run', jobId: 'job1' });
  });

  it('resolves Ctrl+Shift+M to a merge when the job has a mergeable gate', () => {
    expect(
      resolveJobActionShortcut({
        event: key('m'),
        selectedJobId: 'job1',
        runGate: undefined,
        mergeGate: { canMerge: true, busy: false },
      }),
    ).toEqual({ type: 'merge', jobId: 'job1' });
  });

  it('returns null for run when the gate is missing, has no trigger, is disabled, or is busy', () => {
    const base = { event: key('r'), selectedJobId: 'job1', mergeGate: undefined };
    expect(resolveJobActionShortcut({ ...base, runGate: undefined })).toBeNull();
    expect(resolveJobActionShortcut({ ...base, runGate: { busy: false } })).toBeNull();
    expect(resolveJobActionShortcut({ ...base, runGate: { triggerNodeId: 't1', disabledReason: 'saving', busy: false } })).toBeNull();
    expect(resolveJobActionShortcut({ ...base, runGate: { triggerNodeId: 't1', busy: true } })).toBeNull();
  });

  it('returns null for merge when the gate is missing, not mergeable, or busy', () => {
    const base = { event: key('m'), selectedJobId: 'job1', runGate: undefined };
    expect(resolveJobActionShortcut({ ...base, mergeGate: undefined })).toBeNull();
    expect(resolveJobActionShortcut({ ...base, mergeGate: { canMerge: false, busy: false } })).toBeNull();
    expect(resolveJobActionShortcut({ ...base, mergeGate: { canMerge: true, busy: true } })).toBeNull();
  });

  it('returns null when no job is selected', () => {
    expect(
      resolveJobActionShortcut({
        event: key('r'),
        selectedJobId: null,
        runGate: { triggerNodeId: 't1', busy: false },
        mergeGate: { canMerge: true, busy: false },
      }),
    ).toBeNull();
  });

  it('ignores the wrong modifiers and unrelated keys', () => {
    const gates = {
      selectedJobId: 'job1',
      runGate: { triggerNodeId: 't1', busy: false },
      mergeGate: { canMerge: true, busy: false },
    };
    expect(resolveJobActionShortcut({ ...gates, event: key('r', { shiftKey: false }) })).toBeNull();
    expect(resolveJobActionShortcut({ ...gates, event: key('r', { ctrlKey: false }) })).toBeNull();
    expect(resolveJobActionShortcut({ ...gates, event: key('r', { altKey: true }) })).toBeNull();
    expect(resolveJobActionShortcut({ ...gates, event: key('m', { metaKey: true }) })).toBeNull();
    expect(resolveJobActionShortcut({ ...gates, event: key('k') })).toBeNull();
  });
});

/**
 * Ctrl+Shift+L — the chat agent shortcut.
 *
 * It is an ENGAGE key, not a toggle. The distinction is the whole point: a
 * toggle pressed while the sidebar happens to be open would CLOSE the chat the
 * user just asked to type in. So "engage" covers both a hidden sidebar and a
 * shown one whose composer does not hold the cursor, and only a press made from
 * INSIDE the sidebar closes it again.
 */
describe('resolveChatDockShortcut', () => {
  const key = (k: string, over: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent => ({
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
    key: k,
    ...over,
  });

  it('engages from a hidden sidebar', () => {
    expect(resolveChatDockShortcut({ event: key('l'), dockOpen: false, focusInDock: false })).toBe('engage');
  });

  it('engages — never closes — when the sidebar is shown but the cursor is elsewhere', () => {
    // The press that means "let me type to the agent", made from a terminal or
    // an editor. A plain toggle would close the sidebar here.
    expect(resolveChatDockShortcut({ event: key('l'), dockOpen: true, focusInDock: false })).toBe('engage');
  });

  it('closes only when the cursor is already inside the sidebar', () => {
    expect(resolveChatDockShortcut({ event: key('l'), dockOpen: true, focusInDock: true })).toBe('close');
  });

  it('still engages if focus is somehow in a hidden sidebar', () => {
    // Not reachable through the UI, but "closed" must never be the answer for a
    // sidebar that is already hidden.
    expect(resolveChatDockShortcut({ event: key('l'), dockOpen: false, focusInDock: true })).toBe('engage');
  });

  it('accepts the shifted capital L the browser actually reports', () => {
    expect(resolveChatDockShortcut({ event: key('L'), dockOpen: false, focusInDock: false })).toBe('engage');
  });

  it('ignores the wrong modifiers and unrelated keys', () => {
    const at = { dockOpen: false, focusInDock: false };
    expect(resolveChatDockShortcut({ ...at, event: key('l', { shiftKey: false }) })).toBeNull();
    expect(resolveChatDockShortcut({ ...at, event: key('l', { ctrlKey: false }) })).toBeNull();
    expect(resolveChatDockShortcut({ ...at, event: key('l', { altKey: true }) })).toBeNull();
    expect(resolveChatDockShortcut({ ...at, event: key('l', { metaKey: true }) })).toBeNull();
    expect(resolveChatDockShortcut({ ...at, event: key('k') })).toBeNull();
  });
});

describe('isArchiveJobShortcut', () => {
  const key = (k: string, over: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent => ({
    ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, key: k, ...over,
  });

  it('is Cmd+Delete on a Mac — the delete key (Backspace) and forward delete', () => {
    expect(isArchiveJobShortcut(key('Backspace', { metaKey: true }), true)).toBe(true);
    expect(isArchiveJobShortcut(key('Delete', { metaKey: true }), true)).toBe(true);
  });

  it('is Ctrl+Delete / Ctrl+Backspace elsewhere', () => {
    expect(isArchiveJobShortcut(key('Delete', { ctrlKey: true }), false)).toBe(true);
    expect(isArchiveJobShortcut(key('Backspace', { ctrlKey: true }), false)).toBe(true);
  });

  it('takes only the platform primary modifier', () => {
    expect(isArchiveJobShortcut(key('Backspace', { ctrlKey: true }), true)).toBe(false);
    expect(isArchiveJobShortcut(key('Delete', { metaKey: true }), false)).toBe(false);
    expect(isArchiveJobShortcut(key('Delete', { ctrlKey: true, metaKey: true }), false)).toBe(false);
    expect(isArchiveJobShortcut(key('Backspace'), true)).toBe(false);
  });

  it('is not the old Ctrl+Shift+D, nor Delete with Shift or Alt', () => {
    expect(isArchiveJobShortcut(key('D', { ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(isArchiveJobShortcut(key('Delete', { ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(isArchiveJobShortcut(key('Backspace', { metaKey: true, altKey: true }), true)).toBe(false);
  });
});
