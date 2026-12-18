// @vitest-environment jsdom
/**
 * The buffer store's two jobs beyond holding text: telling different file sets
 * apart, and guarding the page against discarding unsaved work.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import {
  bufferKey,
  readDocs,
  writeDocs,
  readTabs,
  writeTabs,
  forgetProject,
  anyUnsaved,
  unloadGuardInstalled,
} from './bufferStore';
import type { OpenDocument } from './useOpenDocuments';

const doc = (over: Partial<OpenDocument> = {}): OpenDocument => ({
  path: '/p/a.ts',
  content: 'on disk\n',
  saved: 'on disk\n',
  status: 'ready',
  ...over,
});

/**
 * The store is module-global on purpose — that is what lets buffers outlive the
 * pane — so a test that leaves work behind arms the unload guard for the next
 * one. Every key handed out here is released afterwards.
 */
const issued = new Set<string>();
const key = () => {
  const k = `srv-1 proj-${Math.random().toString(36).slice(2)} /p`;
  issued.add(k);
  return k;
};

afterEach(() => {
  for (const k of issued) forgetProject(k);
  issued.clear();
});

describe('bufferKey — which files are these?', () => {
  it('separates the same project id on two different workspaces', () => {
    // A workspace restored from another carries its project ids across. Handing
    // one's unsaved buffers to the other means a save writes A's work into B.
    expect(bufferKey({ serverId: 'srv-A', projectId: 'tank_X', root: '/app' })).not.toBe(
      bufferKey({ serverId: 'srv-B', projectId: 'tank_X', root: '/app' }),
    );
  });

  it('separates a project that was repointed at a different folder', () => {
    // Same id, but every remembered path now belongs to a different tree — and
    // the paths are what a save writes to.
    expect(bufferKey({ serverId: 'srv-A', projectId: 'tank_X', root: '/app/old' })).not.toBe(
      bufferKey({ serverId: 'srv-A', projectId: 'tank_X', root: '/app/new' }),
    );
  });

  it('is the same key for the same files', () => {
    expect(bufferKey({ serverId: 'srv-A', projectId: 'tank_X', root: '/app' })).toBe(
      bufferKey({ serverId: 'srv-A', projectId: 'tank_X', root: '/app' }),
    );
  });
});

describe('bufferStore — settling in-flight state', () => {
  it('hands back an interrupted save as an error, not as still saving', () => {
    const k = key();
    writeDocs(k, new Map([['/p/a.ts', doc({ content: 'my work\n', status: 'saving' })]]));
    const restored = readDocs(k).get('/p/a.ts')!;
    // 'saving' would disable the Save button forever: the write that set it died
    // with the pane.
    expect(restored.status).toBe('error');
    expect(restored.error).toMatch(/interrupted/i);
    expect(restored.content).toBe('my work\n');
    expect(restored.saved).toBe('on disk\n');
  });

  it('leaves every other status alone', () => {
    const k = key();
    writeDocs(
      k,
      new Map([
        ['/p/a.ts', doc()],
        ['/p/b.ts', doc({ path: '/p/b.ts', status: 'loading', content: '', saved: '' })],
        ['/p/c.ts', doc({ path: '/p/c.ts', status: 'binary', content: '', saved: '' })],
      ]),
    );
    const restored = readDocs(k);
    expect(restored.get('/p/a.ts')!.status).toBe('ready');
    expect(restored.get('/p/b.ts')!.status).toBe('loading');
    expect(restored.get('/p/c.ts')!.status).toBe('binary');
  });
});

describe('bufferStore — residue', () => {
  it('keeps nothing for a project that was merely visited', () => {
    const k = key();
    writeTabs(k, { tabs: [], activeId: null });
    writeDocs(k, new Map());
    // Not "an empty entry" — no entry, so browsing many projects costs nothing.
    expect(readTabs(k)).toBeNull();
  });

  it('releases a project once its last file is closed', () => {
    const k = key();
    writeTabs(k, { tabs: [{ id: '/p/a.ts', pinned: true }], activeId: '/p/a.ts' });
    writeDocs(k, new Map([['/p/a.ts', doc({ content: 'my work\n' })]]));
    writeTabs(k, { tabs: [], activeId: null });
    writeDocs(k, new Map());
    expect(readTabs(k)).toBeNull();
    expect(anyUnsaved()).toBe(false);
  });
});

describe('bufferStore — the unload guard', () => {
  const add = vi.spyOn(window, 'addEventListener');
  const remove = vi.spyOn(window, 'removeEventListener');

  beforeEach(() => {
    add.mockClear();
    remove.mockClear();
  });

  it('arms itself as soon as there is unsaved work, with no editor mounted', () => {
    // This is the whole reason the store owns the listener: the pane that used to
    // own it is unmounted by a project switch or a navigation, taking the guard
    // over off-screen work with it.
    const k = key();
    expect(unloadGuardInstalled()).toBe(false);
    writeDocs(k, new Map([['/p/a.ts', doc({ content: 'my work\n' })]]));
    expect(unloadGuardInstalled()).toBe(true);
    expect(add).toHaveBeenCalledWith('beforeunload', expect.any(Function));
  });

  it('disarms once the work is saved', () => {
    const k = key();
    writeDocs(k, new Map([['/p/a.ts', doc({ content: 'my work\n' })]]));
    expect(unloadGuardInstalled()).toBe(true);
    writeDocs(k, new Map([['/p/a.ts', doc({ content: 'my work\n', saved: 'my work\n' })]]));
    expect(unloadGuardInstalled()).toBe(false);
    expect(remove).toHaveBeenCalledWith('beforeunload', expect.any(Function));
  });

  it('stays armed for one project while another has nothing unsaved', () => {
    const dirty = key();
    const clean = key();
    writeDocs(dirty, new Map([['/p/a.ts', doc({ content: 'my work\n' })]]));
    writeDocs(clean, new Map([['/p/b.ts', doc({ path: '/p/b.ts' })]]));
    expect(unloadGuardInstalled()).toBe(true);
    // Losing the clean project changes nothing — the dirty one still needs it.
    forgetProject(clean);
    expect(unloadGuardInstalled()).toBe(true);
    forgetProject(dirty);
    expect(unloadGuardInstalled()).toBe(false);
  });

  it('does not count a document that was never read as unsaved', () => {
    const k = key();
    writeDocs(
      k,
      new Map([
        ['/p/a.ts', doc({ status: 'unreadable', content: '', saved: '', error: 'nope' })],
        ['/p/b.ts', doc({ path: '/p/b.ts', status: 'binary', content: '', saved: '' })],
      ]),
    );
    expect(anyUnsaved()).toBe(false);
    expect(unloadGuardInstalled()).toBe(false);
  });
});
