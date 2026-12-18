import { describe, it, expect } from 'vitest';
import { dedupeChannelName } from './channelName';

describe('dedupeChannelName', () => {
  it('returns the base label when unused', () => {
    expect(dedupeChannelName('Widget', [])).toBe('Widget');
    expect(dedupeChannelName('Todo', ['Roadmap', 'Bugs'])).toBe('Todo');
  });

  it('suffixes " 2" when the base is taken', () => {
    expect(dedupeChannelName('Widget', ['Widget'])).toBe('Widget 2');
    expect(dedupeChannelName('Todo', ['Todo'])).toBe('Todo 2');
  });

  it('skips to the first free integer suffix', () => {
    expect(dedupeChannelName('Widget', ['Widget', 'Widget 2', 'Widget 3'])).toBe('Widget 4');
    expect(dedupeChannelName('Widget', ['Widget', 'Widget 3'])).toBe('Widget 2');
  });

  it('is case-insensitive and trims existing names', () => {
    expect(dedupeChannelName('Widget', ['  widget '])).toBe('Widget 2');
    expect(dedupeChannelName('Widget', ['WIDGET', 'Widget 2'])).toBe('Widget 3');
  });
});
