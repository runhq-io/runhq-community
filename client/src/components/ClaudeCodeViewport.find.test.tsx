// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { ClaudeStreamEvent } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

/** Find in the Formatted view: Ctrl+F, a count, stepping, and the painted matches. */

function installServer(replay: ClaudeStreamEvent[]) {
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({ success: true, events: replay, claudeSessionId: 'cs-1', cwd: '/proj', resumed: false }),
      send: vi.fn().mockResolvedValue({ success: true }),
      signalUserInput: vi.fn(),
      disconnect: vi.fn(),
      onEvent: vi.fn(() => () => {}),
    },
  };
}

const said = (uuid: string, text: string): ClaudeStreamEvent => ({ type: 'user', uuid, message: { content: [{ type: 'text', text }] } }) as ClaudeStreamEvent;
const answered = (id: string, text: string): ClaudeStreamEvent => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } }) as ClaudeStreamEvent;

/** The Custom Highlight API, which jsdom lacks: a registry the test can read. */
class FakeHighlight extends Set<Range> {
  constructor(...ranges: Range[]) {
    super(ranges);
  }
}
const highlights = new Map<string, FakeHighlight>();

beforeEach(() => {
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  highlights.clear();
  vi.stubGlobal('Highlight', FakeHighlight);
  vi.stubGlobal('CSS', { highlights });
  // jsdom lays nothing out: every match sits on one 16px line at the view's top.
  Range.prototype.getBoundingClientRect = () => ({ top: 0, bottom: 16, left: 0, right: 0, width: 0, height: 16, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const painted = (name: string) => [...(highlights.get(name) ?? [])].map((r) => r.toString());

describe('ClaudeCodeViewport — find', () => {
  it('opens on Ctrl+F, counts and steps through matches, paints them, and clears on Escape', async () => {
    installServer([
      said('u1', 'where is the deploy script?'),
      answered('m1', 'The **deploy** script is `scripts/deploy.sh`.'),
    ]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText('where is the deploy script?')).toBeTruthy());

    const composer = screen.getByRole('textbox');
    composer.focus();
    fireEvent.keyDown(composer, { key: 'f', ctrlKey: true });

    const box = await screen.findByRole('textbox', { name: 'Find' });
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: 'deploy' } });

    await waitFor(() => expect(screen.getByText('1 of 3')).toBeTruthy());
    expect(painted('chat-find-current')).toEqual(['deploy']);
    expect(painted('chat-find')).toHaveLength(2);

    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.getByText('2 of 3')).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(screen.getByText('3 of 3')).toBeTruthy();

    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('search', { name: 'Find in conversation' })).toBeNull();
    expect(highlights.size).toBe(0);
    expect(document.activeElement).toBe(composer);
  });

  it('says so when nothing matches', async () => {
    installServer([said('u1', 'hello'), answered('m1', 'Hi there.')]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText('Hi there.')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Find in conversation' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Find' }), { target: { value: 'zebra' } });
    await waitFor(() => expect(screen.getByText('No results')).toBeTruthy());
  });
});
