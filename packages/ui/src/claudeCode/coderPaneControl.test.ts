import { beforeEach, describe, expect, it, vi } from 'vitest';
import { coderPaneMenuRow, useCoderPaneControlStore, type CoderPaneControl } from './coderPaneControl';

const control = (over: Partial<CoderPaneControl> = {}): CoderPaneControl => ({
  view: 'chat',
  chatDisabled: false,
  terminalDisabled: false,
  blocker: null,
  show: vi.fn(),
  ...over,
});

describe('coderPaneMenuRow — the view that is not on screen', () => {
  it('offers the terminal from Formatted', () => {
    expect(coderPaneMenuRow(control())).toEqual({ target: 'terminal', disabled: false, reason: null });
  });

  it('offers Formatted from the terminal', () => {
    expect(coderPaneMenuRow(control({ view: 'terminal' }))).toEqual({ target: 'chat', disabled: false, reason: null });
  });

  it('says why Formatted cannot be opened', () => {
    const blocker = 'Free the shell first — it is running something else';
    expect(coderPaneMenuRow(control({ view: 'terminal', chatDisabled: true, blocker }))).toEqual({ target: 'chat', disabled: true, reason: blocker });
  });

  it('cannot move a pane that is still settling', () => {
    expect(coderPaneMenuRow(control({ view: 'settling', terminalDisabled: true, chatDisabled: true }))).toEqual({ target: 'terminal', disabled: true, reason: null });
  });
});

describe('useCoderPaneControlStore', () => {
  beforeEach(() => useCoderPaneControlStore.setState({ panes: {} }));

  it('keeps a newer pane when an older one for the job goes away', () => {
    const { publish, withdraw } = useCoderPaneControlStore.getState();
    const older = control();
    const newer = control();
    publish('j1', older);
    publish('j1', newer);
    withdraw('j1', older.show);
    expect(useCoderPaneControlStore.getState().panes.j1).toBe(newer);
    withdraw('j1', newer.show);
    expect(useCoderPaneControlStore.getState().panes.j1).toBeUndefined();
  });
});
