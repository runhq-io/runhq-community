// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { PreviewStartupListEditor } from './PreviewStartupListEditor';
import type { PreviewStartupEntry, ProjectTabEntry } from '@runhq/server-protocol';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

/**
 * jsdom has no DataTransfer. Build a minimal stub and dispatch the native
 * drag sequence the component listens for. React 18 (createRoot) delegates
 * listeners at the root, so bubbling native events reach the synthetic
 * handlers, and `e.dataTransfer` maps to `nativeEvent.dataTransfer`.
 */
function makeDataTransfer() {
  const store: Record<string, string> = {};
  return {
    effectAllowed: 'none',
    dropEffect: 'none',
    setData: (k: string, v: string) => { store[k] = v; },
    getData: (k: string) => store[k] ?? '',
  };
}

function fireDrag(from: HTMLElement | null, to: HTMLElement | null) {
  expect(from).not.toBeNull();
  expect(to).not.toBeNull();
  if (!from || !to) return;
  const dt = makeDataTransfer();
  for (const [type, target] of [
    ['dragstart', from],
    ['dragover', to],
    ['drop', to],
    ['dragend', from],
  ] as const) {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: dt, configurable: true });
    act(() => { target.dispatchEvent(ev); });
  }
}

/** The draggable row container for the entry whose badge testid matches.
 *  Returns null when the component has no draggable rows yet (pre-implementation). */
function rowFor(container: HTMLElement, badgeTestId: string): HTMLElement | null {
  const badge = container.querySelector(`[data-testid="${badgeTestId}"]`) as HTMLElement | null;
  if (!badge) return null;
  return badge.closest('[draggable="true"]') as HTMLElement | null;
}

describe('PreviewStartupListEditor', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  it('renders empty state when value is []', () => {
    act(() => { root.render(<PreviewStartupListEditor value={[]} onChange={() => {}} />); });
    expect(container.textContent).toContain('noStartCommands');
  });

  it('renders a browser entry with a URL input', () => {
    const entry: PreviewStartupEntry = { id: 'a', type: 'browser', url: 'http://x' };
    act(() => { root.render(<PreviewStartupListEditor value={[entry]} onChange={() => {}} />); });
    const url = container.querySelector('input[data-testid="startup-url"]') as HTMLInputElement;
    expect(url).not.toBeNull();
    expect(url.value).toBe('http://x');
  });

  it('renders a terminal entry with a command textarea', () => {
    const entry: PreviewStartupEntry = { id: 'b', type: 'terminal', command: 'npm run dev' };
    act(() => { root.render(<PreviewStartupListEditor value={[entry]} onChange={() => {}} />); });
    const cmd = container.querySelector('textarea[data-testid="startup-command"]') as HTMLTextAreaElement;
    expect(cmd).not.toBeNull();
    expect(cmd.value).toBe('npm run dev');
  });

  it('renders a static type badge (no toggle) for an existing entry', () => {
    const entry: PreviewStartupEntry = { id: 'b', type: 'terminal', command: 'npm run dev' };
    act(() => { root.render(<PreviewStartupListEditor value={[entry]} onChange={() => {}} />); });
    expect(container.querySelector('[data-testid="type-badge-terminal"]')).not.toBeNull();
    expect(container.querySelector('button[data-testid="type-browser"]')).toBeNull();
    expect(container.querySelector('button[data-testid="type-terminal"]')).toBeNull();
  });

  it('"add browser" prepends a blank browser entry', () => {
    const onChange = vi.fn();
    act(() => { root.render(<PreviewStartupListEditor value={[]} onChange={onChange} />); });
    const addBtn = container.querySelector('button[data-testid="add-startup"]') as HTMLButtonElement;
    act(() => { addBtn.click(); });
    const browserOpt = container.querySelector('button[data-testid="add-browser"]') as HTMLButtonElement;
    act(() => { browserOpt.click(); });
    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as PreviewStartupEntry[];
    expect(next).toHaveLength(1);
    expect(next[0].type).toBe('browser');
    expect(next[0].id).toBeTruthy();
  });

  it('"add terminal" prepends a blank terminal entry', () => {
    const onChange = vi.fn();
    const existing: PreviewStartupEntry = { id: 'old', type: 'browser', url: 'http://x' };
    act(() => { root.render(<PreviewStartupListEditor value={[existing]} onChange={onChange} />); });
    const addBtn = container.querySelector('button[data-testid="add-startup"]') as HTMLButtonElement;
    act(() => { addBtn.click(); });
    const terminalOpt = container.querySelector('button[data-testid="add-terminal"]') as HTMLButtonElement;
    act(() => { terminalOpt.click(); });
    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as PreviewStartupEntry[];
    expect(next).toHaveLength(2);
    expect(next[0].type).toBe('terminal');
    expect(next[1].id).toBe('old');
  });

  describe('locked intrinsic rows (folder / activity)', () => {
    const lockedValue: ProjectTabEntry[] = [
      { id: 'folder', type: 'folder' },
      { id: 'activity', type: 'activity' },
      { id: 'b1', type: 'browser', url: 'http://x' },
    ];

    it('renders the folder row label (folderTab i18n key)', () => {
      act(() => { root.render(<PreviewStartupListEditor value={lockedValue} onChange={() => {}} />); });
      const folderBadge = container.querySelector('[data-testid="type-badge-folder"]') as HTMLElement;
      expect(folderBadge).not.toBeNull();
      expect(folderBadge.textContent).toContain('folderTab');
    });

    it('renders the activity row label (activityTab i18n key)', () => {
      act(() => { root.render(<PreviewStartupListEditor value={lockedValue} onChange={() => {}} />); });
      const activityBadge = container.querySelector('[data-testid="type-badge-activity"]') as HTMLElement;
      expect(activityBadge).not.toBeNull();
      expect(activityBadge.textContent).toContain('activityTab');
    });

    it('locked rows render NO remove/X button and NO url/name/command input', () => {
      act(() => { root.render(<PreviewStartupListEditor value={lockedValue} onChange={() => {}} />); });

      // Locate the folder row container (the closest ancestor div with the badge)
      const folderBadge = container.querySelector('[data-testid="type-badge-folder"]') as HTMLElement;
      const folderRow = folderBadge.closest('[class*="rounded-lg"]') as HTMLElement;
      expect(folderRow.querySelector('[aria-label="dragToReorder"]')).not.toBeNull(); // drag handle exists
      // No remove button (aria-label contains 'removeStartCommand' key)
      const removeButtons = Array.from(folderRow.querySelectorAll('button')).filter(
        (b) => b.getAttribute('aria-label') === 'removeStartCommand',
      );
      expect(removeButtons).toHaveLength(0);
      // No url input, no command textarea, no name input
      expect(folderRow.querySelector('input[data-testid="startup-url"]')).toBeNull();
      expect(folderRow.querySelector('textarea[data-testid="startup-command"]')).toBeNull();
      expect(folderRow.querySelector('input[aria-label="startCommandName"]')).toBeNull();

      // Same checks for the activity row
      const activityBadge = container.querySelector('[data-testid="type-badge-activity"]') as HTMLElement;
      const activityRow = activityBadge.closest('[class*="rounded-lg"]') as HTMLElement;
      const removeButtonsActivity = Array.from(activityRow.querySelectorAll('button')).filter(
        (b) => b.getAttribute('aria-label') === 'removeStartCommand',
      );
      expect(removeButtonsActivity).toHaveLength(0);
      expect(activityRow.querySelector('input[data-testid="startup-url"]')).toBeNull();
      expect(activityRow.querySelector('textarea[data-testid="startup-command"]')).toBeNull();
      expect(activityRow.querySelector('input[aria-label="startCommandName"]')).toBeNull();
    });

    it('Add menu offers ONLY browser and terminal — no folder/activity option', () => {
      act(() => { root.render(<PreviewStartupListEditor value={lockedValue} onChange={() => {}} />); });
      const addBtn = container.querySelector('button[data-testid="add-startup"]') as HTMLButtonElement;
      act(() => { addBtn.click(); });
      expect(container.querySelector('button[data-testid="add-browser"]')).not.toBeNull();
      expect(container.querySelector('button[data-testid="add-terminal"]')).not.toBeNull();
      expect(container.querySelector('button[data-testid="add-folder"]')).toBeNull();
      expect(container.querySelector('button[data-testid="add-activity"]')).toBeNull();
    });

    it('regression: browser row in the same list still shows remove button + url input', () => {
      act(() => { root.render(<PreviewStartupListEditor value={lockedValue} onChange={() => {}} />); });
      const browserBadge = container.querySelector('[data-testid="type-badge-browser"]') as HTMLElement;
      const browserRow = browserBadge.closest('[class*="rounded-lg"]') as HTMLElement;

      const removeBtn = browserRow.querySelector('button[aria-label="removeStartCommand"]');
      expect(removeBtn).not.toBeNull();
      const urlInput = browserRow.querySelector('input[data-testid="startup-url"]') as HTMLInputElement;
      expect(urlInput).not.toBeNull();
      expect(urlInput.value).toBe('http://x');
    });
  });

  describe('public preview toggle (browser rows)', () => {
    it('shows a public toggle on browser rows that persists `public`', () => {
      const onChange = vi.fn();
      const value: ProjectTabEntry[] = [{ id: 'b1', type: 'browser', url: 'http://localhost:3000' }];
      act(() => { root.render(<PreviewStartupListEditor value={value as any} onChange={onChange} />); });

      const toggle = container.querySelector('[data-testid="public-toggle-b1"]') as HTMLButtonElement;
      expect(toggle).not.toBeNull();
      act(() => { toggle.click(); });

      expect(onChange).toHaveBeenCalledWith([
        { id: 'b1', type: 'browser', url: 'http://localhost:3000', public: true },
      ]);
    });

    it('does NOT show a public toggle on terminal rows', () => {
      const value: ProjectTabEntry[] = [{ id: 't1', type: 'terminal', command: 'npm run dev' }];
      act(() => { root.render(<PreviewStartupListEditor value={value as any} onChange={vi.fn()} />); });
      expect(container.querySelector('[data-testid="public-toggle-t1"]')).toBeNull();
    });

    it('shows a copy-link button only when the browser tab is public', () => {
      const value: ProjectTabEntry[] = [{ id: 'b1', type: 'browser', url: 'http://localhost:3000' }];
      act(() => { root.render(<PreviewStartupListEditor value={value as any} onChange={vi.fn()} />); });
      expect(container.querySelector('[data-testid="copy-public-link-b1"]')).toBeNull();

      const publicValue: ProjectTabEntry[] = [{ id: 'b1', type: 'browser', url: 'http://localhost:3000', public: true } as any];
      act(() => { root.render(<PreviewStartupListEditor value={publicValue as any} onChange={vi.fn()} />); });
      expect(container.querySelector('[data-testid="copy-public-link-b1"]')).not.toBeNull();
    });

    it('copy-public-link button shows "publicLinkCopied" label after a successful clipboard write', async () => {
      // Stub navigator.clipboard.writeText to resolve immediately.
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
        writable: true,
      });
      // Stub window.server so copyPublicLink doesn't blow up trying to use toProxyUrl.
      (window as any).server = undefined;

      const publicValue: ProjectTabEntry[] = [{ id: 'b1', type: 'browser', url: 'http://localhost:3000', public: true } as any];
      act(() => { root.render(<PreviewStartupListEditor value={publicValue as any} onChange={vi.fn()} />); });

      const copyBtn = container.querySelector('[data-testid="copy-public-link-b1"]') as HTMLButtonElement;
      expect(copyBtn).not.toBeNull();

      // Click and flush all microtasks (the clipboard promise + state update).
      await act(async () => {
        copyBtn.click();
      });

      // After the async resolves, the button text should switch to the "copied" i18n key.
      expect(copyBtn.textContent).toBe('publicLinkCopied');

      // Cleanup
      (window as any).server = undefined;
    });

    it('copy-public-link passes { withToken: false } to toProxyUrl — must NOT embed owner token', async () => {
      // Stub toProxyUrl to mimic the real API default-true behavior:
      // called WITHOUT { withToken: false } it appends ?token=SECRET; with it, it does not.
      const toProxyUrl = (u: string, opts?: { withToken?: boolean }) =>
        opts?.withToken === false ? `https://proxy/${u}` : `https://proxy/${u}?token=SECRET`;

      (window as any).server = { toProxyUrl };

      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
        writable: true,
      });

      const publicValue: ProjectTabEntry[] = [{ id: 'b1', type: 'browser', url: 'http://localhost:3000', public: true } as any];
      act(() => { root.render(<PreviewStartupListEditor value={publicValue as any} onChange={vi.fn()} />); });

      const copyBtn = container.querySelector('[data-testid="copy-public-link-b1"]') as HTMLButtonElement;
      expect(copyBtn).not.toBeNull();

      await act(async () => {
        copyBtn.click();
      });

      expect(writeText).toHaveBeenCalledTimes(1);
      const copied: string = writeText.mock.calls[0][0];
      // Must be the tokenless proxy URL — no owner token embedded
      expect(copied).toBe('https://proxy/http://localhost:3000');
      expect(copied).not.toContain('token=');

      // Cleanup
      (window as any).server = undefined;
    });
  });

  describe('drag-and-drop reordering', () => {
    const mk = (): ProjectTabEntry[] => [
      { id: 'folder', type: 'folder' },
      { id: 'activity', type: 'activity' },
      { id: 'b1', type: 'browser', url: 'http://x' },
      { id: 't1', type: 'terminal', command: 'echo hi' },
    ];

    it('dragging a terminal row above a browser row reorders via onChange', () => {
      const onChange = vi.fn();
      act(() => { root.render(<PreviewStartupListEditor value={mk()} onChange={onChange} />); });
      fireDrag(rowFor(container, 'type-badge-terminal'), rowFor(container, 'type-badge-browser'));
      expect(onChange).toHaveBeenCalledTimes(1);
      const next = onChange.mock.calls[0][0] as ProjectTabEntry[];
      expect(next.map((e) => e.id)).toEqual(['folder', 'activity', 't1', 'b1']);
    });

    it('the locked folder row is draggable and reorders', () => {
      const onChange = vi.fn();
      act(() => { root.render(<PreviewStartupListEditor value={mk()} onChange={onChange} />); });
      fireDrag(rowFor(container, 'type-badge-folder'), rowFor(container, 'type-badge-terminal'));
      expect(onChange).toHaveBeenCalledTimes(1);
      const next = onChange.mock.calls[0][0] as ProjectTabEntry[];
      expect(next.map((e) => e.id)).toEqual(['activity', 'b1', 't1', 'folder']);
    });

    it('multi-position move lands in one gesture (row 0 -> last)', () => {
      const onChange = vi.fn();
      act(() => { root.render(<PreviewStartupListEditor value={mk()} onChange={onChange} />); });
      fireDrag(rowFor(container, 'type-badge-folder'), rowFor(container, 'type-badge-terminal'));
      expect(onChange).toHaveBeenCalledTimes(1);
      const next = onChange.mock.calls[0][0] as ProjectTabEntry[];
      expect(next[next.length - 1].id).toBe('folder');
    });

    it('dropping a row onto itself is a no-op (no onChange)', () => {
      const onChange = vi.fn();
      act(() => { root.render(<PreviewStartupListEditor value={mk()} onChange={onChange} />); });
      const browserRow = rowFor(container, 'type-badge-browser');
      fireDrag(browserRow, browserRow);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('every row exposes a drag handle (dragToReorder aria-label)', () => {
      act(() => { root.render(<PreviewStartupListEditor value={mk()} onChange={() => {}} />); });
      const handles = container.querySelectorAll('[aria-label="dragToReorder"]');
      expect(handles.length).toBe(4);
    });

    it('no up/down chevron reorder buttons remain', () => {
      act(() => { root.render(<PreviewStartupListEditor value={mk()} onChange={() => {}} />); });
      expect(container.querySelector('button[aria-label="moveStartCommandUp"]')).toBeNull();
      expect(container.querySelector('button[aria-label="moveStartCommandDown"]')).toBeNull();
    });
  });
});
