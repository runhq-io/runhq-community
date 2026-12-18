// @vitest-environment jsdom
/**
 * Typing into the composer re-draws only the composer.
 *
 * The composer's text lives in the viewport, so each keystroke renders the
 * viewport again — and the conversation it draws. Parsing every message's
 * markdown again on every key made typing lag behind the fingers in a long
 * job. A keystroke changes no message, so it draws none and parses none.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import type { ClaudeStreamEvent } from '@runhq/ui';
import { IDBFactory } from 'fake-indexeddb';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';

const parses = vi.hoisted(() => ({ count: 0 }));
const drawn = vi.hoisted(() => ({ count: 0 }));
vi.mock('./claudeCode/ClaudeTurnBlocks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./claudeCode/ClaudeTurnBlocks')>();
  const Real = actual.ClaudeTurnBlocks;
  return {
    ...actual,
    ClaudeTurnBlocks: (props: Parameters<typeof Real>[0]) => {
      drawn.count += 1;
      return Real(props);
    },
  };
});
vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-markdown')>();
  const Real = actual.default as unknown as (props: Record<string, unknown>) => JSX.Element;
  return {
    ...actual,
    default: (props: Record<string, unknown>) => {
      parses.count += 1;
      return Real(props);
    },
  };
});

const { ClaudeCodeViewport } = await import('./ClaudeCodeViewport');

const said = (uuid: string, text: string): ClaudeStreamEvent => ({ type: 'user', uuid, message: { content: [{ type: 'text', text }] } }) as ClaudeStreamEvent;
const answered = (id: string, text: string): ClaudeStreamEvent => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } }) as ClaudeStreamEvent;

const TURNS = 40;
function conversation(): ClaudeStreamEvent[] {
  const events: ClaudeStreamEvent[] = [];
  for (let i = 0; i < TURNS; i++) {
    events.push(said(`u${i}`, `question ${i} about \`file${i}.ts\``));
    events.push(answered(`m${i}`, `## Answer ${i}\n\nThe **fix** is in \`src/file${i}.ts\`:\n\n- one\n- two\n\n| a | b |\n|---|---|\n| ${i} | x |\n`));
  }
  return events;
}

beforeEach(() => {
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({ success: true, events: conversation(), claudeSessionId: 'cs-1', cwd: '/proj', resumed: false }),
      send: vi.fn().mockResolvedValue({ success: true }),
      signalUserInput: vi.fn(),
      disconnect: vi.fn(),
      onEvent: vi.fn(() => () => {}),
    },
  };
});
afterEach(() => cleanup());

describe('ClaudeCodeViewport — typing cost', () => {
  it('a keystroke draws and parses no message again', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText(`question ${TURNS - 1} about`, { exact: false })).toBeTruthy());
    const composer = screen.getByRole('textbox') as HTMLTextAreaElement;

    parses.count = 0;
    drawn.count = 0;
    const text = 'please look at this';
    for (let i = 1; i <= text.length; i++) fireEvent.change(composer, { target: { value: text.slice(0, i) } });

    expect(composer.value).toBe(text);
    expect(drawn.count).toBe(0);
    expect(parses.count).toBe(0);
  });
});
