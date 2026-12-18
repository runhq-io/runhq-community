import { describe, it, expect } from 'vitest';
import { resolvePreviewStartups, legacyBrowserId, legacyCommandId } from './resolvePreviewCommands.js';
import type { Channel } from '@runhq/server-protocol';

function ch(partial: Partial<Channel> & { id?: string }): Channel {
  return {
    id: 'c1',
    serverId: 's1',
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
    ...partial,
  } as Channel;
}

describe('resolvePreviewStartups (server)', () => {
  it('returns previewStartups verbatim when present and non-empty', () => {
    const channel = ch({
      agentConfig: {
        previewStartups: [
          { id: 'a', type: 'browser', url: 'http://localhost:3000' },
          { id: 'b', type: 'terminal', name: 'Dev', command: 'npm run dev' },
        ],
      } as any,
    });
    expect(resolvePreviewStartups(channel)).toEqual([
      { id: 'a', type: 'browser', url: 'http://localhost:3000' },
      { id: 'b', type: 'terminal', name: 'Dev', command: 'npm run dev' },
    ]);
  });

  it('returns [] for fully empty config', () => {
    expect(resolvePreviewStartups(ch({}))).toEqual([]);
  });

  it('synthesizes a browser entry from legacy previewUrl', () => {
    const out = resolvePreviewStartups(ch({ previewUrl: 'http://localhost:5180' }));
    expect(out).toEqual([
      { id: legacyBrowserId('c1'), type: 'browser', url: 'http://localhost:5180' },
    ]);
  });

  it('synthesizes terminal entries from legacy previewStartCommands', () => {
    const out = resolvePreviewStartups(ch({
      agentConfig: {
        previewStartCommands: [
          { id: 't1', name: 'Dev', command: 'npm run dev' },
          { id: 't2', command: 'npm run test' },
        ],
      } as any,
    }));
    expect(out).toEqual([
      { id: 't1', type: 'terminal', name: 'Dev', command: 'npm run dev' },
      { id: 't2', type: 'terminal', command: 'npm run test' },
    ]);
  });

  it('synthesizes a single terminal entry from legacy previewStartCommand', () => {
    const out = resolvePreviewStartups(ch({
      agentConfig: { previewStartCommand: 'npm start' } as any,
    }));
    expect(out).toEqual([
      { id: legacyCommandId('c1'), type: 'terminal', command: 'npm start' },
    ]);
  });

  it('combines legacy previewUrl + previewStartCommands (browser first)', () => {
    const out = resolvePreviewStartups(ch({
      previewUrl: 'http://localhost:3000',
      agentConfig: {
        previewStartCommands: [{ id: 't1', command: 'npm run dev' }],
      } as any,
    }));
    expect(out).toEqual([
      { id: legacyBrowserId('c1'), type: 'browser', url: 'http://localhost:3000' },
      { id: 't1', type: 'terminal', command: 'npm run dev' },
    ]);
  });

  it('previewStartups (when non-empty) takes precedence over legacy fields', () => {
    const out = resolvePreviewStartups(ch({
      previewUrl: 'http://legacy',
      agentConfig: {
        previewStartCommand: 'legacy',
        previewStartups: [{ id: 'x', type: 'browser', url: 'http://new' }],
      } as any,
    }));
    expect(out).toEqual([{ id: 'x', type: 'browser', url: 'http://new' }]);
  });

  it('empty previewStartups falls through to legacy', () => {
    const out = resolvePreviewStartups(ch({
      previewUrl: 'http://legacy',
      agentConfig: { previewStartups: [] } as any,
    }));
    expect(out).toEqual([
      { id: legacyBrowserId('c1'), type: 'browser', url: 'http://legacy' },
    ]);
  });
});
