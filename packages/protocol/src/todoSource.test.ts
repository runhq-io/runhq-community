import { describe, it, expect } from 'vitest';
import { isUntrustedTodoSource, todoSourceTypeOf } from './index';

describe('todo sources', () => {
  it('maps canonical sources to what the workspace calls them', () => {
    expect(todoSourceTypeOf('workspace')).toBe('native');
    expect(todoSourceTypeOf('widget')).toBe('widget');
    expect(todoSourceTypeOf('evolve')).toBe('evolve');
    expect(todoSourceTypeOf('errors')).toBe('errors');
    // A source a newer BE invents is not written by a member here.
    expect(todoSourceTypeOf('something-new')).toBe('evolve');
  });
  it('trusts only what a member or agent wrote here', () => {
    expect(isUntrustedTodoSource('native')).toBe(false);
    expect(isUntrustedTodoSource(undefined)).toBe(false);
    expect(isUntrustedTodoSource(null)).toBe(false);
    expect(isUntrustedTodoSource('widget')).toBe(true);
    expect(isUntrustedTodoSource('evolve')).toBe(true);
    // An error fix task quotes messages and stacks from a public intake.
    expect(isUntrustedTodoSource('errors')).toBe(true);
  });
});
