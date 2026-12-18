import { describe, it, expect } from 'vitest';
import { runtimeStateToClass, runtimeStateToA11yKey } from './nodeRuntimeClass';

describe('runtimeStateToClass', () => {
  it('lights only the running state with the active spotlight', () => {
    expect(runtimeStateToClass('running', false)).toBe('wf-active');
  });

  it('adds the reduced-motion variant when requested', () => {
    expect(runtimeStateToClass('running', true)).toBe('wf-active wf-active-reduced-motion');
  });

  it.each(['idle', 'pending', 'success', 'error', 'skipped'] as const)(
    'renders no decoration for non-running state %s',
    (state) => {
      expect(runtimeStateToClass(state, false)).toBe('');
      expect(runtimeStateToClass(state, true)).toBe('');
    },
  );
});

describe('runtimeStateToA11yKey', () => {
  it('still maps every state for screen-reader announcements', () => {
    expect(runtimeStateToA11yKey('success')).toBe('canvas.state.success');
    expect(runtimeStateToA11yKey('running')).toBe('canvas.state.running');
  });
});
