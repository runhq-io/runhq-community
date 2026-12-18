import { describe, expect, it } from 'vitest';
import { taskShareUrl, taskLinkDestination, taskForwardFromQuery } from './taskLink';

const FULL = '0e00000b-0000-4000-8000-000000000000';

describe('taskShareUrl', () => {
  it('mints a pretty /task/<8-char> link from the task id', () => {
    expect(taskShareUrl('https://app.example.com', FULL)).toBe('https://app.example.com/task/0e00000b');
  });

  it('uses the whole id when it is shorter than 8 chars', () => {
    expect(taskShareUrl('https://app.example.com', 'abc123')).toBe('https://app.example.com/task/abc123');
  });
});

describe('taskLinkDestination', () => {
  it('routes straight to the owning channel with ?todo= when channelId is known', () => {
    expect(taskLinkDestination({ serverId: 'ws_a', channelId: 'chan_x', taskId: FULL })).toBe(
      `/server/ws_a/channel/chan_x?todo=${encodeURIComponent(FULL)}`,
    );
  });

  it('falls back to the /todo/ deep-link path when channelId is null', () => {
    expect(taskLinkDestination({ serverId: 'ws_a', channelId: null, taskId: FULL })).toBe(
      `/server/ws_a/todo/${encodeURIComponent(FULL)}`,
    );
  });
});

describe('taskForwardFromQuery', () => {
  it('forwards a legacy ?todo=<uuid> root link to /task/<uuid>', () => {
    expect(taskForwardFromQuery(`?todo=${FULL}`)).toBe(`/task/${FULL}`);
  });

  it('returns null when there is no todo param', () => {
    expect(taskForwardFromQuery('?channel=chan_x')).toBeNull();
    expect(taskForwardFromQuery('')).toBeNull();
  });

  it('encodes the id into the path segment', () => {
    expect(taskForwardFromQuery('?todo=a%2Fb')).toBe('/task/a%2Fb');
  });
});
