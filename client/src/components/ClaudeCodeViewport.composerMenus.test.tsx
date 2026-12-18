// @vitest-environment jsdom
/**
 * The composer's `/` command menu, `@` file menu and Ctrl+R history search,
 * over a stubbed `window.server.claudeCode` that answers the way the server
 * does from claude 2.1.337 (`claude:commands`, `claude:file_suggestions`).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import type { ClaudeStreamEvent, ComposerCommand } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';
import { NAMED_SEND } from '../test/namedSend';

const COMMANDS: ComposerCommand[] = [
  { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional custom summarization instructions>', aliases: [], builtin: true, source: null },
  { name: 'context', description: 'Show current context usage', argumentHint: '', aliases: [], builtin: true, source: null },
  { name: 'superpowers:brainstorming', description: 'Use before any creative work', argumentHint: '', aliases: [], builtin: false, source: null },
  { name: 'codex-review', description: 'Run a review loop', argumentHint: '', aliases: [], builtin: false, source: 'project' },
];

const FILES: Record<string, string[]> = {
  '': ['client/', 'docs/', 'README.md'],
  cl: ['client/', 'client/src/App.tsx'],
  'client/': ['client/src/', 'client/package.json'],
};

let emit: ((data: { instanceId: string; event: ClaudeStreamEvent }) => void) | null;
let claudeCode: Record<string, ReturnType<typeof vi.fn>>;

function installServer() {
  emit = null;
  claudeCode = {
    connect: vi.fn().mockResolvedValue({ success: true, events: [], claudeSessionId: 'cs-1', cwd: '/proj', resumed: false }),
    send: vi.fn().mockResolvedValue({ success: true }),
    signalUserInput: vi.fn(),
    interrupt: vi.fn().mockResolvedValue({ success: true }),
    disconnect: vi.fn(),
    onEvent: vi.fn((cb: typeof emit) => {
      emit = cb;
      return () => {};
    }),
    commands: vi.fn().mockResolvedValue({ success: true, commands: COMMANDS }),
    fileSuggestions: vi.fn(async (_id: string, query: string) => ({ success: true, paths: FILES[query] ?? [] })),
  };
  (window as unknown as { server: unknown }).server = { claudeCode };
}

let instance = 0;
/** The conversation on screen. */
const current = () => `claude-${instance}`;

const live = async (event: ClaudeStreamEvent) => {
  await act(async () => {
    emit?.({ instanceId: current(), event });
  });
};

async function composer() {
  // A fresh instance id per test: the file index is warmed once per conversation.
  instance += 1;
  const id = current();
  render(<ClaudeCodeViewport instanceId={id} isActive />);
  await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
  const input = screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
  await act(async () => { input.focus(); });
  return { id, input };
}

/** Type `text` with the caret at its end (or where `|` is). */
async function type(input: HTMLTextAreaElement, text: string) {
  const caret = text.includes('|') ? text.indexOf('|') : text.length;
  const value = text.replace('|', '');
  await act(async () => {
    fireEvent.change(input, { target: { value } });
    input.setSelectionRange(caret, caret);
    fireEvent.keyUp(input, { key: 'x' });
  });
}

const key = async (input: HTMLTextAreaElement, init: Parameters<typeof fireEvent.keyDown>[1]) => {
  let notPrevented = true;
  await act(async () => { notPrevented = fireEvent.keyDown(input, init); });
  return notPrevented;
};

const options = (name: string) => within(screen.getByRole('listbox', { name })).getAllByRole('option');

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  installServer();
});

describe('the / menu', () => {
  it("lists the CLI's commands with their descriptions, commands before skills, and the chat's own", async () => {
    const { id, input } = await composer();
    await type(input, '/');
    await waitFor(() => expect(claudeCode.commands).toHaveBeenCalledWith(id));
    const list = await screen.findByRole('listbox', { name: 'Commands' });
    await waitFor(() => expect(within(list).getAllByRole('option')).toHaveLength(6));
    const rows = within(list).getAllByRole('option').map((o) => o.textContent);
    const names = within(list).getAllByRole('option').map((o) => o.querySelector('.font-mono')!.firstChild!.textContent);
    expect(names).toEqual(['/compact', '/context', '/login', '/logout', '/codex-review', '/superpowers:brainstorming']);
    expect(rows[0]).toContain('Free up context');
    expect(rows[0]).toContain('<optional custom summarization instructions>');
    expect(rows[4]).toContain('/codex-review');
    expect(rows[4]).toContain('project');
    expect(rows[5]).toContain('superpowers');
    expect(list.textContent).toContain('Skills');
  });

  it('filters as you type and inserts the pick on Enter, ready for arguments', async () => {
    const { input } = await composer();
    await type(input, '/brain');
    await waitFor(() => expect(options('Commands')[0].textContent).toContain('/superpowers:brainstorming'));
    expect(await key(input, { key: 'Enter' })).toBe(false);
    expect(input.value).toBe('/superpowers:brainstorming ');
    expect(claudeCode.send).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull();
  });

  it('moves with ↑/↓ (wrapping), and Tab takes the highlighted row', async () => {
    const { input } = await composer();
    await type(input, '/co');
    await waitFor(() => expect(options('Commands').length).toBeGreaterThanOrEqual(3));
    expect(options('Commands')[0].getAttribute('aria-selected')).toBe('true');
    await key(input, { key: 'ArrowDown' });
    expect(options('Commands')[1].getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options('Commands')[1].id);
    await key(input, { key: 'ArrowUp' });
    await key(input, { key: 'ArrowUp' });
    expect(options('Commands').at(-1)!.getAttribute('aria-selected')).toBe('true');
    await key(input, { key: 'ArrowDown' });
    await key(input, { key: 'ArrowDown' });
    await key(input, { key: 'Tab' });
    expect(input.value).toBe('/context ');
  });

  it('sends on Enter when the command is already typed in full', async () => {
    const { id, input } = await composer();
    await type(input, '/compact');
    await waitFor(() => expect(options('Commands')[0].textContent).toContain('/compact'));
    await key(input, { key: 'Enter' });
    await waitFor(() => expect(claudeCode.send).toHaveBeenCalledWith(id, '/compact', NAMED_SEND));
  });

  it('Esc closes the menu and leaves the turn running; the next Esc stops it', async () => {
    const { input } = await composer();
    await live({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'go' }] } });
    await live({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'working' } } });
    await type(input, '/co');
    await waitFor(() => expect(screen.getByRole('listbox', { name: 'Commands' })).toBeTruthy());
    await key(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull();
    expect(claudeCode.interrupt).not.toHaveBeenCalled();
    expect(input.value).toBe('/co');
    await key(input, { key: 'Escape' });
    expect(claudeCode.interrupt).toHaveBeenCalled();
  });

  it('a tap picks without taking focus off the composer', async () => {
    const { input } = await composer();
    await type(input, '/cont');
    await waitFor(() => expect(options('Commands')[0].textContent).toContain('/context'));
    const row = options('Commands')[0];
    // Pressing the row is cancelled, so focus (and a soft keyboard) stays put.
    expect(fireEvent.mouseDown(row)).toBe(false);
    await act(async () => { fireEvent.click(row); });
    expect(input.value).toBe('/context ');
    expect(document.activeElement).toBe(input);
  });

  it('never opens for a slash later in the message', async () => {
    const { input } = await composer();
    await type(input, 'run /compact');
    expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull();
  });
});

describe('the @ menu', () => {
  it('warms the file index when the composer is first focused', async () => {
    const { id } = await composer();
    await waitFor(() => expect(claudeCode.fileSuggestions).toHaveBeenCalledWith(id, ''));
  });

  it("asks the CLI's index for what is typed after @ and inserts the path with a space", async () => {
    const { id, input } = await composer();
    await type(input, 'look at @cl');
    await waitFor(() => expect(claudeCode.fileSuggestions).toHaveBeenCalledWith(id, 'cl'));
    await waitFor(() => expect(options('Files').map((o) => o.textContent)).toEqual(['client/', 'client/src/App.tsx']));
    await key(input, { key: 'ArrowDown' });
    await key(input, { key: 'Enter' });
    expect(input.value).toBe('look at @client/src/App.tsx ');
  });

  it('a folder stays open: the menu goes on into it', async () => {
    const { id, input } = await composer();
    await type(input, '@cl');
    await waitFor(() => expect(options('Files')[0].textContent).toBe('client/'));
    await key(input, { key: 'Tab' });
    expect(input.value).toBe('@client/');
    await waitFor(() => expect(claudeCode.fileSuggestions).toHaveBeenCalledWith(id, 'client/'));
    await waitFor(() => expect(options('Files').map((o) => o.textContent)).toEqual(['client/src/', 'client/package.json']));
  });

  it('says so when nothing matches', async () => {
    const { input } = await composer();
    await type(input, '@zzz');
    expect(await screen.findByText('No matching files')).toBeTruthy();
  });

  it('an email address is not a mention', async () => {
    const { input } = await composer();
    await waitFor(() => expect(claudeCode.fileSuggestions).toHaveBeenCalledTimes(1));
    await type(input, 'mail me at a@example.com');
    await act(async () => {});
    expect(claudeCode.fileSuggestions).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('listbox', { name: 'Files' })).toBeNull();
  });

  it('is not offered in a Codex chat, whose CLI has no file index; / offers only the chat\'s own commands', async () => {
    const { input } = await composer();
    await live({ type: 'runhq:session', coder: 'codex', claudeSessionId: '', cwd: '/proj', resumed: false, kind: 'process', terminalId: null } as ClaudeStreamEvent);
    claudeCode.fileSuggestions.mockClear();
    claudeCode.commands.mockClear();
    await type(input, '@cl');
    await act(async () => {});
    expect(claudeCode.fileSuggestions).not.toHaveBeenCalled();
    await type(input, '/');
    await waitFor(() => expect(options('Commands').map((o) => o.querySelector('.font-mono')!.textContent)).toEqual(['/login', '/logout']));
    expect(claudeCode.commands).not.toHaveBeenCalled();
  });
});

describe('Ctrl+R history search', () => {
  async function withHistory() {
    const c = await composer();
    for (const [i, text] of ['fix the login bug', 'run the tests', 'Fix the LOGOUT button'].entries()) {
      await live({ type: 'user', uuid: `u${i}`, message: { content: [{ type: 'text', text }] } });
      await live({ type: 'result', subtype: 'success' });
    }
    return c;
  }
  const search = () => screen.getByLabelText('Search earlier messages') as HTMLInputElement;

  it('opens on Ctrl+R — taking the key from the page — and puts the chosen message in the composer', async () => {
    const { input } = await withHistory();
    await type(input, 'draft');
    expect(await key(input, { key: 'r', ctrlKey: true })).toBe(false);
    expect(document.activeElement).toBe(search());
    await act(async () => { fireEvent.change(search(), { target: { value: 'fix' } }); });
    const rows = options('Earlier messages');
    // Newest nearest the composer: last in the list, and highlighted.
    expect(rows.map((r) => r.textContent)).toEqual(['fix the login bug', 'Fix the LOGOUT button']);
    expect(rows[1].getAttribute('aria-selected')).toBe('true');
    // Ctrl+R again steps to the older match.
    await act(async () => { fireEvent.keyDown(search(), { key: 'r', ctrlKey: true }); });
    expect(options('Earlier messages')[0].getAttribute('aria-selected')).toBe('true');
    await act(async () => { fireEvent.keyDown(search(), { key: 'Enter' }); });
    expect(screen.queryByLabelText('Search earlier messages')).toBeNull();
    expect(input.value).toBe('fix the login bug');
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(input.value.length);
  });

  it('Esc cancels and leaves the draft as it was', async () => {
    const { input } = await withHistory();
    await type(input, 'draft');
    await key(input, { key: 'r', ctrlKey: true });
    await act(async () => { fireEvent.change(search(), { target: { value: 'tests' } }); });
    await act(async () => { fireEvent.keyDown(search(), { key: 'Escape' }); });
    expect(screen.queryByLabelText('Search earlier messages')).toBeNull();
    expect(input.value).toBe('draft');
    expect(claudeCode.interrupt).not.toHaveBeenCalled();
  });

  it('leaves Cmd+R (reload on a Mac) and Ctrl+Shift+R to the page', async () => {
    const { input } = await withHistory();
    expect(await key(input, { key: 'r', metaKey: true })).toBe(true);
    expect(await key(input, { key: 'R', ctrlKey: true, shiftKey: true })).toBe(true);
    expect(screen.queryByLabelText('Search earlier messages')).toBeNull();
  });

  it('says when nothing matches', async () => {
    const { input } = await withHistory();
    await key(input, { key: 'r', ctrlKey: true });
    await act(async () => { fireEvent.change(search(), { target: { value: 'deploy' } }); });
    expect(screen.getByText('No match')).toBeTruthy();
  });
});
