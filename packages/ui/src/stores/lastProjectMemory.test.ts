/**
 * Root-cause regression — "switching back to a workspace opens the wrong
 * project" (project A was open in a workspace; coming back from another
 * workspace opened project B).
 *
 * Reproduced against the real stores: the per-server memory the entry seed
 * reads was ONE shared key, `runhq:last-view:<serverId>`, written by FOUR
 * different stores — project, job, channel and agent-entity selection. The
 * desktop tab shell's seed only honours `{type:'project'}`, so the first job
 * the user opened inside the project (the Jobs tab is the default view)
 * overwrote the memory with `{type:'job'}`. On re-entry the seed discarded it
 * and fell back to `getProjectList()[0]` — the first project by sortOrder.
 *
 * Second defect in the same path: the seed read the value with a raw
 * `localStorage.getItem` while the write goes through `platform().storage`,
 * which in the Tauri desktop app is a filesystem-backed store. There the
 * restore could never work at all. Hence the async adapter used below — it
 * resolves on a later macrotask, exactly like the desktop store.
 *
 * Contract: the last project opened on a server is remembered under its OWN
 * key, through the platform storage adapter, and no other kind of selection
 * can erase it.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { Project } from '@runhq/server-protocol';
import { configurePlatform } from '../platform';
import { useProjectStore } from './projectStore';
import { useJobStore } from './jobStore';
import { useChannelStore } from './channelStore';
import { useAgentEntityStore } from './agentEntityStore';
import { useConnectionStore } from './connectionStore';
import { rememberLastProject, readLastProject, resolveEntryProject } from './lastProjectMemory';

const SERVER_A = 'srv_indie';
const SERVER_B = 'srv_runhq';

/**
 * Storage that resolves on a LATER MACROTASK — the Tauri desktop adapter's
 * semantics (tauri-plugin-store round-trips through IPC), which a
 * localStorage-shaped fake would hide.
 */
const backing = new Map<string, string>();
const storage = {
  get: (k: string) => new Promise<string | null>((r) => setTimeout(() => r(backing.get(k) ?? null), 0)),
  set: (k: string, v: string) => new Promise<void>((r) => setTimeout(() => { backing.set(k, v); r(); }, 0)),
  remove: (k: string) => new Promise<void>((r) => setTimeout(() => { backing.delete(k); r(); }, 0)),
};
try {
  configurePlatform({
    storage,
    secureStorage: { ...storage, isSecure: true },
    env: { apiUrl: '', consoleUrl: '', isDev: true },
    navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
    timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
  } as any);
} catch {
  // Already configured by an earlier import in this module graph.
}

const project = (id: string, name: string, sortOrder: number): Project =>
  ({
    id, serverId: SERVER_A, name, icon: null, color: null,
    startingFolder: '/app/data/home', tabs: [], sortOrder, createdAt: 0, updatedAt: 0,
  }) as Project;

/** Drain pending microtasks/macrotasks so fire-and-forget persistence lands. */
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  backing.clear();
  useConnectionStore.setState({ serverId: SERVER_A });
  useProjectStore.setState({ projects: new Map(), selectedProjectId: null, projectVisits: {} });
});

describe('lastProjectMemory', () => {
  it('round-trips the last project through the platform storage adapter', async () => {
    rememberLastProject(SERVER_A, 'p_arcade');
    await flush();
    expect(await readLastProject(SERVER_A)).toBe('p_arcade');
  });

  it('keeps servers isolated — one workspace never answers for another', async () => {
    rememberLastProject(SERVER_A, 'p_arcade');
    rememberLastProject(SERVER_B, 'p_runhq_main');
    await flush();
    expect(await readLastProject(SERVER_A)).toBe('p_arcade');
    expect(await readLastProject(SERVER_B)).toBe('p_runhq_main');
  });

  it('returns null for a server that was never visited', async () => {
    expect(await readLastProject('srv_never_opened')).toBeNull();
  });

  it('migrates a legacy `last-view` entry that still holds a project', async () => {
    backing.set(`runhq:last-view:${SERVER_A}`, JSON.stringify({ type: 'project', id: 'p_arcade' }));
    expect(await readLastProject(SERVER_A)).toBe('p_arcade');
  });

  it('ignores a legacy `last-view` entry holding a non-project selection', async () => {
    backing.set(`runhq:last-view:${SERVER_A}`, JSON.stringify({ type: 'job', id: 'job_1' }));
    expect(await readLastProject(SERVER_A)).toBeNull();
  });

  it('ignores malformed legacy data instead of throwing', async () => {
    backing.set(`runhq:last-view:${SERVER_A}`, '{not json');
    expect(await readLastProject(SERVER_A)).toBeNull();
  });

  it('prefers its own key over a stale legacy entry', async () => {
    backing.set(`runhq:last-view:${SERVER_A}`, JSON.stringify({ type: 'project', id: 'p_old' }));
    rememberLastProject(SERVER_A, 'p_arcade');
    await flush();
    expect(await readLastProject(SERVER_A)).toBe('p_arcade');
  });
});

describe('selectProject records the workspace’s last project', () => {
  it('remembers the project the user opened', async () => {
    useProjectStore.getState().selectProject('p_arcade');
    await flush();
    expect(await readLastProject(SERVER_A)).toBe('p_arcade');
  });

  it('THE BUG: opening a job inside the project must not erase it', async () => {
    useProjectStore.getState().selectProject('p_arcade');
    await flush();

    useJobStore.getState().selectJob('job_1');
    await flush();

    expect(await readLastProject(SERVER_A)).toBe('p_arcade');
  });

  it('a channel or agent selection must not erase it either', async () => {
    useProjectStore.getState().selectProject('p_arcade');
    await flush();

    useChannelStore.getState().selectChannel('ch_1');
    useAgentEntityStore.getState().selectAgentEntity('ae_1');
    await flush();

    expect(await readLastProject(SERVER_A)).toBe('p_arcade');
  });

  it('does not record anything when there is no connected server', async () => {
    useConnectionStore.setState({ serverId: null });
    useProjectStore.getState().selectProject('p_arcade');
    await flush();
    expect(await readLastProject(SERVER_A)).toBeNull();
  });
});

describe('the reported journey: Studio/arcade → RunHQ → back to Studio', () => {
  it('re-opens arcade, not the first project by sort order', async () => {
    // In Studio: "studio-new" sorts first, "arcade" is the one the user opened.
    useProjectStore.getState().hydrateProjects([
      project('p_studionew', 'studio-new', 0),
      project('p_arcade', 'arcade', 1),
    ]);
    useProjectStore.getState().selectProject('p_arcade');
    // The Jobs tab is the default view, so a job gets selected inside it —
    // this is what used to erase the memory.
    useJobStore.getState().selectJob('job_1');
    await flush();

    // Switch to the RunHQ workspace: stores are cleared and re-hydrated.
    useConnectionStore.setState({ serverId: SERVER_B });
    useProjectStore.getState().clearAll();
    useProjectStore.getState().hydrateProjects([project('p_runhq', 'runhq', 0)]);
    useProjectStore.getState().selectProject('p_runhq');
    await flush();

    // ...and back to Studio. Entry URL is the bare `/server/<id>` the switcher
    // navigates to, so nothing in the URL names a project.
    useConnectionStore.setState({ serverId: SERVER_A });
    useProjectStore.getState().clearAll();
    useProjectStore.getState().hydrateProjects([
      project('p_studionew', 'studio-new', 0),
      project('p_arcade', 'arcade', 1),
    ]);

    const seed = resolveEntryProject({
      urlProjectId: undefined,
      rememberedProjectId: await readLastProject(SERVER_A),
      exists: (id) => useProjectStore.getState().projects.has(id),
      firstProjectId: useProjectStore.getState().getProjectList()[0]?.id,
    });

    expect(seed).toBe('p_arcade');
  });
});

describe('resolveEntryProject', () => {
  const exists = (id: string) => ['p_arcade', 'p_studionew'].includes(id);

  it('a project in the URL wins — a deep link is explicit intent', () => {
    expect(
      resolveEntryProject({
        urlProjectId: 'p_studionew',
        rememberedProjectId: 'p_arcade',
        exists,
        firstProjectId: 'p_studionew',
      }),
    ).toBe('p_studionew');
  });

  it('falls back to the remembered project when the URL names none', () => {
    expect(
      resolveEntryProject({ rememberedProjectId: 'p_arcade', exists, firstProjectId: 'p_studionew' }),
    ).toBe('p_arcade');
  });

  it('ignores a URL project that no longer exists', () => {
    expect(
      resolveEntryProject({
        urlProjectId: 'p_deleted',
        rememberedProjectId: 'p_arcade',
        exists,
        firstProjectId: 'p_studionew',
      }),
    ).toBe('p_arcade');
  });

  it('ignores a remembered project that was deleted since', () => {
    expect(
      resolveEntryProject({ rememberedProjectId: 'p_deleted', exists, firstProjectId: 'p_studionew' }),
    ).toBe('p_studionew');
  });

  it('falls back to the first project when nothing is remembered', () => {
    expect(resolveEntryProject({ exists, firstProjectId: 'p_studionew' })).toBe('p_studionew');
  });

  it('resolves to nothing on a server with no projects at all', () => {
    expect(resolveEntryProject({ rememberedProjectId: 'p_arcade', exists: () => false })).toBeUndefined();
  });
});
