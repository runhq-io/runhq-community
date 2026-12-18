import { describe, it, expect } from 'vitest';
import { addPreviewTabs, previewTabsOf, tabsFromPreviewChannels } from './projectTabs.js';
import type { Channel, ProjectTabEntry } from '@runhq/server-protocol';

describe('addPreviewTabs', () => {
  const folder = { id: 'folder', type: 'folder' } as const;

  it('gives a project with no tabs a page and a dev-server terminal, folder last', () => {
    const r = addPreviewTabs({ tabs: null }, { url: 'http://localhost:5173', command: 'npm run dev' });
    if (typeof r === 'string') throw new Error(r);
    expect(r.tabs.map((t) => t.type)).toEqual(['browser', 'terminal', 'folder']);
    expect(r.tabs[0]).toMatchObject({ type: 'browser', url: 'http://localhost:5173/' });
    expect(r.tabs[1]).toMatchObject({ type: 'terminal', name: 'dev server', command: 'npm run dev' });
    expect(r.tabs[2]).toEqual(folder);
    expect(r.added).toEqual(r.tabs.slice(0, 2));
  });

  it('keeps every existing tab, in order, and adds after the other preview tabs', () => {
    const tabs: ProjectTabEntry[] = [
      { id: 'b1', type: 'browser', url: 'http://localhost:3000/' },
      folder,
      { id: 't1', type: 'terminal', name: 'db', command: 'pg_ctlcluster 15 main start' },
    ];
    const r = addPreviewTabs({ tabs }, { command: 'python app.py', name: 'api' });
    if (typeof r === 'string') throw new Error(r);
    expect(r.tabs.map((t) => t.id).slice(0, 2)).toEqual(['b1', 't1']);
    expect(r.tabs[2]).toMatchObject({ type: 'terminal', name: 'api', command: 'python app.py' });
    expect(r.tabs[3]).toEqual(folder);
  });

  it('does not add a tab that is already there (same URL, same command)', () => {
    const tabs: ProjectTabEntry[] = [
      { id: 'b1', type: 'browser', url: 'http://localhost:5173' },
      { id: 't1', type: 'terminal', command: 'npm run dev' },
      folder,
    ];
    const r = addPreviewTabs({ tabs }, { url: 'http://localhost:5173/', command: '  npm run dev ' });
    if (typeof r === 'string') throw new Error(r);
    expect(r.added).toEqual([]);
    expect(r.tabs).toEqual(tabs);
  });

  it('refuses an addition that names nothing, a non-http URL, or a name without a command', () => {
    expect(addPreviewTabs({ tabs: null }, {})).toMatch(/nothing to add/);
    expect(addPreviewTabs({ tabs: null }, { url: 'localhost:3000' })).toMatch(/full http\(s\) URL/);
    expect(addPreviewTabs({ tabs: null }, { url: 'file:///etc/passwd' })).toMatch(/full http\(s\) URL/);
    expect(addPreviewTabs({ tabs: null }, { url: 'http://localhost:3000', name: 'x' })).toMatch(/needs --command/);
  });
});

describe('previewTabsOf', () => {
  it('is the browser and terminal tabs only', () => {
    expect(previewTabsOf({ tabs: [{ id: 'folder', type: 'folder' }, { id: 'b', type: 'browser', url: 'http://x/' }] }))
      .toEqual([{ id: 'b', type: 'browser', url: 'http://x/' }]);
    expect(previewTabsOf({ tabs: null })).toEqual([]);
  });
});

describe('tabsFromPreviewChannels', () => {
  const ch = (over: Partial<Channel> = {}): Channel => ({
    id: 'ch1',
    serverId: 's',
    name: 'preview',
    description: null,
    type: 'browser',
    enabledFeatures: ['preview'],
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
    assistantAgentId: null,
    assistantSessionId: null,
    ...over,
  });

  it('channel entries first (in channel order), folder LAST, no activity', () => {
    const tabs = tabsFromPreviewChannels([
      ch({ id: 'a', previewUrl: 'http://x' }),
      ch({ id: 'b', agentConfig: { previewStartups: [{ id: 't1', type: 'terminal', command: 'npm run dev' }] } }),
    ]);
    expect(tabs[0]).toMatchObject({ type: 'browser', url: 'http://x' });
    expect(tabs[1]).toMatchObject({ type: 'terminal', command: 'npm run dev' });
    expect(tabs[tabs.length - 1]).toEqual({ id: 'folder', type: 'folder' });
    expect(tabs.some(t => t.type === 'activity')).toBe(false);
  });
  it('returns just folder for no channels', () => {
    expect(tabsFromPreviewChannels([]).map(t => t.type)).toEqual(['folder']);
  });
  it('skips channels with no startups (folder only)', () => {
    expect(tabsFromPreviewChannels([ch({ id: 'empty' })]).map(t => t.type)).toEqual(['folder']);
  });
});
