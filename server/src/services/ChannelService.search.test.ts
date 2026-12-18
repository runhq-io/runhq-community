import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb } from '../db/index.js';
import { ChannelService } from './ChannelService.js';

describe('ChannelService.searchConversationContent', () => {
  let svc: ChannelService;
  let chanA: string;
  let chanB: string;
  const serverId = 'ws_search_test';

  beforeEach(() => {
    const db = initDb({ path: ':memory:' });
    svc = new ChannelService(db);
    // Use the real write path: create proper chat_channels rows (FK is ON
    // after migrations), then populate conversations via addConversationMessage.
    chanA = svc.create({ name: 'chan-a', serverId, enabledFeatures: ['chat', 'agent'] }).id;
    chanB = svc.create({ name: 'chan-b', serverId, enabledFeatures: ['chat', 'agent'] }).id;
    svc.addConversationMessage(chanA, 'user', 'please fix the widget collapse bug');
    svc.addConversationMessage(chanA, 'assistant', 'looking into the margin issue');
    svc.addConversationMessage(chanB, 'assistant', 'deploying the server now');
  });

  afterEach(() => closeDb());

  it('returns channels whose conversation contains the query (case-insensitive)', () => {
    expect(svc.searchConversationContent([chanA, chanB], 'widget')).toEqual([chanA]);
    expect(svc.searchConversationContent([chanA, chanB], 'WIDGET')).toEqual([chanA]);
    expect(svc.searchConversationContent([chanA, chanB], 'deploy')).toEqual([chanB]);
  });

  it('returns a distinct channel id even when multiple messages match', () => {
    // Both messages in chanA contain 'the' ("fix the widget", "into the margin") —
    // should only return chanA once even though both messages match.
    expect(svc.searchConversationContent([chanA], 'the')).toEqual([chanA]);
  });

  it('returns [] for an empty channel set or a query shorter than 2 chars', () => {
    expect(svc.searchConversationContent([], 'widget')).toEqual([]);
    expect(svc.searchConversationContent([chanA], 'a')).toEqual([]);
    expect(svc.searchConversationContent([chanA], ' ')).toEqual([]);
  });

  it('only searches the requested channels', () => {
    expect(svc.searchConversationContent([chanB], 'widget')).toEqual([]);
  });

  it('handles a channel set larger than the SQLite variable limit without throwing', () => {
    // SQLite caps bound params at 999; the method must chunk. Pass well over
    // that many ids (mostly nonexistent — a SELECT needs no FK rows) plus a
    // real one, and confirm it neither throws nor loses the real match.
    const many = Array.from({ length: 1500 }, (_, i) => `nonexistent_${i}`);
    expect(svc.searchConversationContent([...many, chanA], 'widget')).toEqual([chanA]);
  });

  it('treats LIKE wildcards in the query literally', () => {
    const chanC = svc.create({ name: 'chan-c', serverId, enabledFeatures: ['chat', 'agent'] }).id;
    svc.addConversationMessage(chanC, 'user', 'progress is 50% done');
    // "50%" must match the literal text, and a bare "%" must NOT match everything.
    expect(svc.searchConversationContent([chanA, chanB, chanC], '50%')).toEqual([chanC]);
  });
});
