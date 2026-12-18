/**
 * Regression: per-agent editor threads (`__editor:*`, type 'agent-edit') and
 * per-job workflow channels leaked into the web sidebar as navigable pills.
 *
 * `useChannelsByProject` matched them by projectId/categoryId but did not run
 * them through `isNavigableChannel`, so any machinery channel that a stale
 * boot-time backfill had bucketed into a project rendered as a bogus pill.
 * This pins the pure selector the hook now delegates to.
 */
import { describe, it, expect } from 'vitest';
import { selectNavigableChannelsForProject } from './channelStore';

const PROJ = 'proj_1';

type Ch = Parameters<typeof selectNavigableChannelsForProject>[0] extends Iterable<infer T> ? T : never;

// Loose override (`Record<string, unknown>`) so tests can set `type: 'agent-edit'`,
// a runtime-only channel type the AppChannelType enum intentionally omits.
const ch = (over: Record<string, unknown>): Ch => ({
  id: 'c',
  serverId: 's',
  name: 'general',
  type: 'chat',
  enabledFeatures: ['chat'],
  projectId: PROJ,
  categoryId: null,
  sortOrder: 0,
  isPrivate: false,
  createdAt: '',
  ...over,
}) as Ch;

describe('selectNavigableChannelsForProject', () => {
  const noSessions = new Set<string>();

  it('keeps real chat/todo/files/browser channels in the project', () => {
    const channels = [
      ch({ id: 'a', name: 'general', type: 'chat' }),
      ch({ id: 'b', name: 'todo', type: 'todo' }),
      ch({ id: 'd', name: 'files', type: 'files', enabledFeatures: [] }),
    ];
    const result = selectNavigableChannelsForProject(channels, PROJ, noSessions);
    expect(result.map(c => c.id).sort()).toEqual(['a', 'b', 'd']);
  });

  it('excludes agent-edit editor threads (__editor:*) bucketed into the project', () => {
    const channels = [
      ch({ id: 'a', name: 'general', type: 'chat' }),
      ch({ id: 'ed', name: '__editor:ae_abc', type: 'agent-edit', enabledFeatures: ['chat'] }),
    ];
    const result = selectNavigableChannelsForProject(channels, PROJ, noSessions);
    expect(result.map(c => c.id)).toEqual(['a']);
  });

  it('excludes workflow machinery channels', () => {
    const channels = [
      ch({ id: 'a', name: 'general', type: 'chat' }),
      ch({ id: 'wf', name: 'wf-job_x', type: 'workflow', enabledFeatures: [] }),
    ];
    const result = selectNavigableChannelsForProject(channels, PROJ, noSessions);
    expect(result.map(c => c.id)).toEqual(['a']);
  });

  it('excludes agent-feature channels and matches via categoryId for legacy data', () => {
    const channels = [
      ch({ id: 'agent', name: 'bot', type: 'chat', enabledFeatures: ['chat', 'agent'] }),
      ch({ id: 'legacy', name: 'old', type: 'chat', projectId: null, categoryId: PROJ }),
    ];
    const result = selectNavigableChannelsForProject(channels, PROJ, noSessions);
    expect(result.map(c => c.id)).toEqual(['legacy']);
  });

  it('still hides the chat thread backing a job session', () => {
    const channels = [
      ch({ id: 'sess', name: 'work', type: 'chat' }),
      ch({ id: 'keep', name: 'general', type: 'chat' }),
    ];
    const result = selectNavigableChannelsForProject(channels, PROJ, new Set(['sess']));
    expect(result.map(c => c.id)).toEqual(['keep']);
  });

  it('returns nothing for a null project', () => {
    expect(selectNavigableChannelsForProject([ch({})], null, noSessions)).toEqual([]);
  });
});
