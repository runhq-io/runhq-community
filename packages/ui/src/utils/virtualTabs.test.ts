import { describe, it, expect } from 'vitest';
import { isVirtualTabId, virtualTabId, VIRTUAL_TAB_KINDS } from './virtualTabs';

const AGENT = 'chan-1';

describe('isVirtualTabId', () => {
  it('recognises every instance-less pane', () => {
    for (const kind of VIRTUAL_TAB_KINDS) {
      expect(isVirtualTabId(virtualTabId(AGENT, kind), AGENT)).toBe(true);
    }
  });

  it('does not recognise a kind that no longer has a tab', () => {
    // The Claude Code chat became a view of a terminal pane, addressed by the
    // terminal's real instance id. A leftover `_claude` id would otherwise be
    // exempted from the reconcile and leave a blank tool pane on restore.
    expect(isVirtualTabId(`${AGENT}_claude`, AGENT)).toBe(false);
  });

  it('does not recognise a real instance id', () => {
    expect(isVirtualTabId('terminal-3', AGENT)).toBe(false);
    expect(isVirtualTabId('terminal_chat', AGENT)).toBe(false);
  });

  it('is scoped to the channel — another channel\'s virtual tab is not ours', () => {
    // Tab ids are namespaced by channel; treating `chan-2_files` as one of our
    // virtual tabs would skip the reconcile for a tab that cannot render here.
    expect(isVirtualTabId('chan-2_files', AGENT)).toBe(false);
  });

  it('handles a null active tab', () => {
    expect(isVirtualTabId(null, AGENT)).toBe(false);
    expect(isVirtualTabId(undefined, AGENT)).toBe(false);
  });
});
