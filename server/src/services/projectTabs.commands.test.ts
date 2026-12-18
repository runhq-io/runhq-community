import { describe, it, expect } from 'vitest';
import type { Project, ProjectTabEntry } from '@runhq/server-protocol';
import { commandsFromProjectTabs } from './projectTabs.js';

/**
 * Terminal root-cause gate (verified against a live server): project workspace terminal tabs were stuck on "Connecting to
 * terminal…" forever. The server reconcile (instances.ts) derived the command
 * set ONLY from the owning channel's `agentConfig.previewStartCommands` via
 * `resolvePreviewCommands`. For a project's files-channel owner that config is
 * empty — the project's terminal definitions live in `project.tabs`. So
 * `commandsToSpawn` was [], no session was created with a matching
 * `commandId`, and the client (which binds a tab to a session via
 * `session.commandId === tab.id`) showed every terminal as "Connecting…".
 *
 * `commandsFromProjectTabs` is the missing bridge: it turns a project's
 * terminal tabs into `ResolvedPreviewCommand`s whose `id` is the tab id, so
 * the spawned session's `commandId` matches what the client binds on.
 */
const proj = (tabs: ProjectTabEntry[] | null): Project =>
  ({
    id: 'proj_x',
    serverId: 'srv',
    name: 'X',
    startingFolder: '/app/data/home/x',
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    tabs,
  }) as Project;

describe('commandsFromProjectTabs', () => {
  it('maps terminal tabs to ResolvedPreviewCommand with id = tab.id (the commandId the client binds on)', () => {
    const tabs: ProjectTabEntry[] = [
      { id: 'folder', type: 'folder' },
      { id: 'activity', type: 'activity' },
      { id: 'legacy-browser:ch_abc', type: 'browser', url: 'http://localhost:5180' },
      { id: '0e000018-0000-4000-8000-000000000000', type: 'terminal', name: 'web client', command: 'cd ~/projects/shop/client && npm run dev -- --port 5180' },
      { id: '0e000021-0000-4000-8000-000000000000', type: 'terminal', name: 'api server', command: 'cd ~/projects/shop/api && pnpm dev' },
    ];
    expect(commandsFromProjectTabs(proj(tabs))).toEqual([
      { id: '0e000018-0000-4000-8000-000000000000', name: 'web client', command: 'cd ~/projects/shop/client && npm run dev -- --port 5180' },
      { id: '0e000021-0000-4000-8000-000000000000', name: 'api server', command: 'cd ~/projects/shop/api && pnpm dev' },
    ]);
  });

  it('ignores folder/activity/browser entries', () => {
    const tabs: ProjectTabEntry[] = [
      { id: 'folder', type: 'folder' },
      { id: 'activity', type: 'activity' },
      { id: 'b1', type: 'browser', url: 'http://x' },
    ];
    expect(commandsFromProjectTabs(proj(tabs))).toEqual([]);
  });

  it('skips terminal tabs with an empty/whitespace command', () => {
    const tabs: ProjectTabEntry[] = [
      { id: 't1', type: 'terminal', name: 'blank', command: '   ' },
      { id: 't2', type: 'terminal', command: 'echo ok' },
    ];
    expect(commandsFromProjectTabs(proj(tabs))).toEqual([{ id: 't2', command: 'echo ok' }]);
  });

  it('null / undefined / empty tabs → []', () => {
    expect(commandsFromProjectTabs(proj(null))).toEqual([]);
    expect(commandsFromProjectTabs(proj([]))).toEqual([]);
  });
});
