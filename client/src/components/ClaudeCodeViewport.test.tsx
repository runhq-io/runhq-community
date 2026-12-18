// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import type { ClaudeStreamEvent } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { FakeRecognition, installFakeSpeechRecognition, uninstallFakeSpeechRecognition, speechWindow } from '../test/fakeSpeechRecognition';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';
import { NAMED_SEND } from '../test/namedSend';

/**
 * The chat surface over a stubbed `window.server.claudeCode`, fed the event
 * shapes captured from claude 2.1.209. What matters is that the CLI's failure
 * modes come out as states the user can act on — not as chat bubbles.
 */

let emit: ((data: { instanceId: string; event: ClaudeStreamEvent }) => void) | null;
let claudeCode: { connect: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; signalUserInput: ReturnType<typeof vi.fn>; answerQuestion: ReturnType<typeof vi.fn>; interrupt: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; onEvent: ReturnType<typeof vi.fn> };

function installServer(replay: ClaudeStreamEvent[] = []) {
  emit = null;
  claudeCode = {
    connect: vi.fn().mockResolvedValue({ success: true, events: replay, claudeSessionId: 'cs-1', cwd: '/proj', resumed: false }),
    send: vi.fn().mockResolvedValue({ success: true }),
    signalUserInput: vi.fn(),
    answerQuestion: vi.fn().mockResolvedValue({ success: true }),
    interrupt: vi.fn().mockResolvedValue({ success: true }),
    disconnect: vi.fn(),
    onEvent: vi.fn((cb: typeof emit) => {
      emit = cb;
      return () => {};
    }),
  };
  (window as unknown as { server: unknown }).server = { claudeCode };
}

const live = async (event: ClaudeStreamEvent) => {
  await act(async () => {
    emit?.({ instanceId: 'claude-1', event });
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  // The composer keeps its unsent text for the tab (useComposerDraft); every
  // test here is a fresh tab, not the previous test's.
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  installServer();
});

describe('ClaudeCodeViewport — failures the CLI reports as messages', () => {
  it('shows the login card, not a chat bubble, when the stored login is revoked', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive onLogin={() => {}} onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    await live({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } });
    await live({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, error_status: 401, error: 'authentication_failed' });
    expect(screen.getByText(/Retrying \(1\/10\)/)).toBeTruthy();

    await live({
      type: 'assistant',
      message: { id: 'syn', model: '<synthetic>', content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.' }] },
    });
    await live({ type: 'result', subtype: 'success', is_error: true, api_error_status: 401, result: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.' });

    expect(screen.getByText('Sign in to Claude to start')).toBeTruthy();
    expect(screen.getByText('Try again')).toBeTruthy();
    // The synthetic message is the card's explanation, not an answer in the transcript.
    expect(screen.queryByText('hi')).toBeNull();
  });

  it('shows the login card when the login expired and could not be refreshed', async () => {
    // Captured from claude 2.1.294: no 401 and no "/login" on the result —
    // only the failure message's `authentication_failed` tag. It used to be a
    // red banner with no way to sign in.
    render(<ClaudeCodeViewport instanceId="claude-1" isActive onLogin={() => {}} onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    const text = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    await live({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } });
    await live({
      type: 'assistant',
      message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
      error: 'authentication_failed',
      is_api_error_message: true,
    });
    await live({ type: 'result', subtype: 'success', is_error: true, api_error_status: null, terminal_reason: 'api_error', result: text });

    expect(screen.getByText('Sign in to Claude to start')).toBeTruthy();
  });

  it('renders the interrupt marker as a status line, and re-enables Send', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    await live({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'count to 300' }] } });
    await live({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '1 2 3' } } });
    expect(screen.getByTitle('Stop')).toBeTruthy();

    await live({ type: 'user', uuid: 'u2', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } });

    const notice = screen.getByText('Request interrupted by user');
    // A status line: no avatar, italic — not a message from the person.
    expect(notice.closest('.italic')).toBeTruthy();
    expect(screen.queryByTitle('Stop')).toBeNull();
    expect(screen.getByTitle('Send')).toBeTruthy();
  });

  it('reports a completed turn so the owner can re-list conversations', async () => {
    const onTurnComplete = vi.fn();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive onTurnComplete={onTurnComplete} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    await live({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'done' }] } });
    expect(onTurnComplete).not.toHaveBeenCalled();
    await live({ type: 'result', subtype: 'success', total_cost_usd: 0.01 });
    expect(onTurnComplete).toHaveBeenCalledTimes(1);
  });
});

describe('ClaudeCodeViewport — background work', () => {
  it('lists every running task but holds the strip to five rows, scrolling the rest', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    const tasks = Array.from({ length: 12 }, (_, i) => ({ task_id: `t${i}`, task_type: i % 2 ? 'local_agent' : 'local_bash', description: `task ${i}` }));
    await live({ type: 'system', subtype: 'background_tasks_changed', tasks, runhqAt: 1000 } as ClaudeStreamEvent);

    const strip = screen.getByLabelText('Background work');
    expect(within(strip).getByText('task 0')).toBeTruthy();
    expect(within(strip).getByText('task 11')).toBeTruthy();
    // Five 20px rows (each a button: a command opens its output) with four
    // 2px gaps between them; past that it scrolls.
    expect(strip.style.maxHeight).toBe('108px');
    expect(strip.className).toContain('overflow-y-auto');
  });
});

describe('ClaudeCodeViewport — Enter in the composer', () => {
  function mockMatchMedia(matches: Record<string, boolean>) {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: matches[query] ?? false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      onchange: null,
      dispatchEvent: vi.fn(),
    }));
  }
  afterEach(() => { vi.unstubAllGlobals(); });

  async function composer() {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    const textarea = screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'hello' } });
    return textarea;
  }

  it('sends with a hardware keyboard', async () => {
    mockMatchMedia({ '(hover: none)': false });
    const textarea = await composer();
    const enter = fireEvent.keyDown(textarea, { key: 'Enter' });
    // Default prevented: the newline was NOT inserted.
    expect(enter).toBe(false);
    await waitFor(() => expect(claudeCode.send).toHaveBeenCalledWith('claude-1', 'hello', NAMED_SEND));
  });

  it('inserts a newline on a touchscreen, where the on-screen keyboard has no Shift to hold', async () => {
    mockMatchMedia({ '(hover: none)': true });
    const textarea = await composer();
    const enter = fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(enter).toBe(true);
    expect(claudeCode.send).not.toHaveBeenCalled();
    // The send button is how a message goes on a phone.
    expect((screen.getByTitle('Send') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('ClaudeCodeViewport — pictures in the conversation', () => {
  // A 1×1 red PNG; the bytes do not matter, only that the block survives.
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const GIF = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const imageTurn = (uuid: string) => ({
    type: 'user',
    uuid,
    message: {
      content: [
        { type: 'text', text: 'who is this?' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
      ],
    },
  });

  beforeEach(() => {
    // jsdom has no object-URL plumbing; the component's contract is that it
    // asks for one exactly once per distinct picture and hands it back.
    let n = 0;
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(() => `blob:img-${n++}`);
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
  });

  it('renders the attached picture in the turn it was sent with', async () => {
    installServer();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live(imageTurn('u1') as ClaudeStreamEvent);

    expect(screen.getByText('who is this?')).toBeTruthy();
    const img = screen.getByAltText('Attached image') as HTMLImageElement;
    expect(img.src).toBe('blob:img-0');
    // Not a data: URI — see ClaudeChatImage: a re-render must not reallocate it.
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('renders a picture replayed from the transcript on reload', async () => {
    // The reload path: the same block arrives inside connect()'s replay buffer.
    installServer([imageTurn('u1') as ClaudeStreamEvent]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByAltText('Attached image')).toBeTruthy());
  });

  it('opens the expanded view on click and closes it three ways', async () => {
    installServer([imageTurn('u1') as ClaudeStreamEvent]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByAltText('Attached image')).toBeTruthy());

    const open = async () => {
      await act(async () => {
        screen.getAllByAltText('Attached image')[0].closest('button')!.click();
      });
      expect(screen.getByRole('dialog')).toBeTruthy();
    };

    await open();
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(screen.queryByRole('dialog')).toBeNull();

    await open();
    await act(async () => {
      screen.getByLabelText('Close image').click();
    });
    expect(screen.queryByRole('dialog')).toBeNull();

    await open();
    await act(async () => {
      screen.getByRole('dialog').click();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a click on the picture itself does not dismiss the expanded view', async () => {
    installServer([imageTurn('u1') as ClaudeStreamEvent]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByAltText('Attached image')).toBeTruthy());
    await act(async () => {
      screen.getByAltText('Attached image').closest('button')!.click();
    });
    const dialog = screen.getByRole('dialog');
    await act(async () => {
      dialog.querySelector('img')!.click();
    });
    expect(screen.queryByRole('dialog')).toBeTruthy();
  });

  it('puts the pictures above the words, in one row', async () => {
    // The order they were attached in: someone shows you a thing, then asks
    // about it — and three pictures down a column is three screenfuls.
    installServer([
      {
        type: 'user',
        uuid: 'u3',
        message: {
          content: [
            { type: 'text', text: 'who are these?' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
            { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: GIF } },
          ],
        },
      } as ClaudeStreamEvent,
    ]);
    const { container } = render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getAllByAltText('Attached image')).toHaveLength(2));

    const words = screen.getByText('who are these?');
    const [first, second] = screen.getAllByAltText('Attached image');
    // DOCUMENT_POSITION_FOLLOWING: the words come after both pictures.
    expect(first.compareDocumentPosition(words) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(second.compareDocumentPosition(words) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Side by side in one wrapping row, at a shared height.
    const strip = first.closest('div.flex') as HTMLElement;
    expect(strip.className).toContain('flex-wrap');
    expect(strip.contains(second)).toBe(true);
    expect(first.className).toContain('w-auto');
    expect(container.querySelectorAll('img[alt="Attached image"]')).toHaveLength(2);
  });

  it('says a picture is missing rather than drawing a broken image', async () => {
    installServer([
      {
        type: 'user',
        uuid: 'u2',
        message: {
          content: [
            { type: 'text', text: 'and this one' },
            { type: 'image', runhqElided: { mediaType: 'image/png', bytes: 4_200_000 } },
          ],
        },
      } as ClaudeStreamEvent,
    ]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText('and this one')).toBeTruthy());
    expect(screen.getByText(/Image · 4\.0 MB/)).toBeTruthy();
    expect(screen.queryByAltText('Attached image')).toBeNull();
  });
});

describe('ClaudeCodeViewport — pictures waiting in the composer', () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  beforeEach(() => {
    let n = 0;
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(() => `blob:pending-${n++}`);
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
  });

  async function attach(container: HTMLElement) {
    const input = container.querySelector('input[type="file"][accept="image/*"]') as HTMLInputElement;
    const file = new File([Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0))], 'shot.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(screen.getByAltText('shot.png')).toBeTruthy());
  }

  it('shows the picture itself, not a chip, before the message is sent', async () => {
    installServer();
    const { container } = render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await attach(container);
    expect((screen.getByAltText('shot.png') as HTMLImageElement).src).toBe('blob:pending-0');
  });

  it('opens the same expanded view a sent picture does, and can still be removed', async () => {
    installServer();
    const { container } = render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await attach(container);

    await act(async () => {
      screen.getByAltText('shot.png').closest('button')!.click();
    });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('shot.png')).toBeTruthy();
    await act(async () => {
      screen.getByLabelText('Close image').click();
    });

    await act(async () => {
      screen.getByLabelText('Remove shot.png').click();
    });
    expect(screen.queryByAltText('shot.png')).toBeNull();
  });

  it('sends the pending picture as an image content block', async () => {
    installServer();
    const { container } = render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await attach(container);
    await act(async () => {
      screen.getByLabelText('Send').click();
    });
    expect(claudeCode.send).toHaveBeenCalledWith('claude-1', [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    ], NAMED_SEND);
  });
});

/**
 * `/login` and `/logout` in the composer.
 *
 * The stream-json session rejects both ("/login isn't available in this
 * environment") and the people on this surface have no terminal, so the chat
 * has to answer them itself — and must never forward them as a message.
 */
describe('ClaudeCodeViewport — account commands in the composer', () => {
  function loginApi(status: { loggedIn: boolean; email?: string }) {
    return {
      loginStatus: vi.fn().mockResolvedValue({ success: true, status: { authMethod: 'claude.ai', subscriptionType: 'max', email: null, apiKeySource: null, apiProvider: 'firstParty', ...status }, login: { phase: 'idle' } }),
      loginStart: vi.fn().mockResolvedValue({ success: true, login: { phase: 'idle' } }),
      loginCode: vi.fn(),
      loginCancel: vi.fn(),
      logout: vi.fn().mockResolvedValue({ success: true, status: { loggedIn: false, authMethod: 'none', email: null, subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' }, login: { phase: 'idle' } }),
    };
  }

  async function composer(status: { loggedIn: boolean; email?: string } = { loggedIn: true, email: 'me@example.com' }) {
    installServer();
    const login = loginApi(status);
    Object.assign(claudeCode, login);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    return { login, input: screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement };
  }

  const type = async (input: HTMLTextAreaElement, text: string) => {
    await act(async () => {
      fireEvent.change(input, { target: { value: text } });
    });
  };
  const submit = async (input: HTMLTextAreaElement) => {
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
  };

  it('opens the account panel on /logout instead of sending it to a CLI that would refuse it', async () => {
    const { input } = await composer();
    await type(input, '/logout');
    await submit(input);
    expect(claudeCode.send).not.toHaveBeenCalled();
    expect(await screen.findByText('Sign the workspace out of Claude?')).toBeTruthy();
    // And the composer is cleared, so the word is not left to be sent again.
    await act(async () => {
      fireEvent.click(screen.getByText('Cancel'));
    });
    expect((screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement).value).toBe('');
  });

  it('reads /login on a signed-in workspace as switching accounts', async () => {
    const { input } = await composer();
    await type(input, '/login');
    await submit(input);
    expect(claudeCode.send).not.toHaveBeenCalled();
    expect(await screen.findByText('Switch the workspace to another Claude account')).toBeTruthy();
  });

  it('sends a message that merely talks about logging out', async () => {
    const { input } = await composer();
    await type(input, 'how do I logout of the box?');
    await submit(input);
    expect(claudeCode.send).toHaveBeenCalledWith('claude-1', 'how do I logout of the box?', NAMED_SEND);
    expect(screen.queryByText('Sign the workspace out of Claude?')).toBeNull();
  });

  it('offers the commands in the / menu only while one is being typed; a pick goes in the composer, Enter runs it', async () => {
    const { input } = await composer();
    input.focus();
    expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull();

    await type(input, '/lo');
    const list = screen.getByRole('listbox', { name: 'Commands' });
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('/login'),
      expect.stringContaining('/logout'),
    ]);

    // An ordinary message puts it away again.
    await type(input, 'hello');
    expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull();

    await type(input, '/log');
    await act(async () => {
      fireEvent.click(within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option')[1]);
    });
    expect(input.value).toBe('/logout ');
    await submit(input);
    expect(await screen.findByText('Sign the workspace out of Claude?')).toBeTruthy();
    expect(claudeCode.send).not.toHaveBeenCalled();
  });

  it('completes the command being typed on Tab', async () => {
    const { input } = await composer();
    input.focus();
    await type(input, '/logo');
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Tab' });
    });
    expect((screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement).value).toBe('/logout ');
  });
});

describe('ClaudeCodeViewport — the model and effort menu', () => {
  const models = [
    { value: 'default', resolvedModel: 'claude-opus-5[1m]', displayName: 'Default (recommended)', description: 'Opus 5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku', description: 'Haiku 4.5' },
  ];
  const checked = (item: HTMLElement) => item.querySelector('svg') !== null;

  it('marks the effort the CLI reports it is running at — none was passed at spawn', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} onRestartWith={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    // What the server announces once it has asked the CLI (`get_settings`).
    await live({ type: 'runhq:settings', model: null, permissionMode: 'auto', effort: 'high', models } as ClaudeStreamEvent);

    const trigger = screen.getByLabelText('Model: Default, high');
    expect(trigger.textContent).toContain('high');
    fireEvent.click(trigger);
    const items = screen.getAllByRole('menuitem');
    const byLabel = (label: string) => items.find((i) => i.textContent?.startsWith(label))!;
    expect(checked(byLabel('High'))).toBe(true);
    for (const other of ['Low', 'Medium', 'Extra high', 'Max']) expect(checked(byLabel(other))).toBe(false);
    expect(checked(byLabel('Default'))).toBe(true);
  });

  it('does not restart Claude when the level already running is picked', async () => {
    const onRestartWith = vi.fn();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} onRestartWith={onRestartWith} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live({ type: 'runhq:settings', model: null, permissionMode: 'auto', effort: 'high', models } as ClaudeStreamEvent);

    fireEvent.click(screen.getByLabelText('Model: Default, high'));
    const items = screen.getAllByRole('menuitem');
    fireEvent.click(items.find((i) => i.textContent?.startsWith('High'))!);
    expect(onRestartWith).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('Model: Default, high'));
    fireEvent.click(screen.getAllByRole('menuitem').find((i) => i.textContent?.startsWith('Medium'))!);
    expect(onRestartWith).toHaveBeenCalledWith({ effort: 'medium', model: undefined, permissionMode: 'auto' });
  });

  it('restarts on the newer CLI when a model is picked after an update', async () => {
    const onRestartWith = vi.fn();
    const setModel = vi.fn().mockResolvedValue({ success: true });
    Object.assign((window as unknown as { server: { claudeCode: Record<string, unknown> } }).server.claudeCode, { setModel });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} onRestartWith={onRestartWith} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    const updated = [...models, { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable', description: 'Fable 5.2' }];
    await live({ type: 'runhq:settings', model: null, permissionMode: 'auto', effort: 'high', models: updated, modelsNeedRestart: true } as ClaudeStreamEvent);

    fireEvent.click(screen.getByLabelText('Model: Default, high'));
    fireEvent.click(screen.getAllByRole('menuitem').find((i) => i.textContent?.startsWith('Fable'))!);
    expect(onRestartWith).toHaveBeenCalledWith({ effort: 'high', model: 'fable', permissionMode: 'auto' });
    expect(setModel).not.toHaveBeenCalled();
  });

  it('marks nothing when the model has no effort levels', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} onRestartWith={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live({ type: 'runhq:settings', model: 'haiku', permissionMode: 'auto', effort: null, models } as ClaudeStreamEvent);

    fireEvent.click(screen.getByLabelText('Model: Haiku, default effort'));
    const items = screen.getAllByRole('menuitem');
    for (const level of ['Low', 'Medium', 'High', 'Extra high', 'Max']) {
      expect(checked(items.find((i) => i.textContent?.startsWith(level))!)).toBe(false);
    }
  });
});

describe('ClaudeCodeViewport — a message sent while Claude is working', () => {
  // The CLI queues a mid-turn message silently until the next tool boundary,
  // then echoes it with the uuid the server gave it. The server announces the
  // send at once as `runhq:queued`; these are the events as captured on 2.1.267.
  async function busyChat() {
    installServer();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live({ type: 'user', uuid: 'u0', isReplay: true, message: { role: 'user', content: 'run the long thing' } });
    await live({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 6 && echo first-done' } }] } });
    return screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
  }

  it('shows up at once, marked as queued, below the working indicator', async () => {
    await busyChat();
    await live({ type: 'runhq:queued', uuid: 'q1', timestamp: '2026-09-10T16:21:34.000Z', message: { role: 'user', content: [{ type: 'text', text: 'also say hello' }] } });

    const message = screen.getByText('also say hello');
    const queued = screen.getByText('Queued');
    const working = screen.getByText('Claude is working…');
    // DOM order: the conversation, the working indicator, then what is waiting.
    expect(working.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(message.compareDocumentPosition(queued) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('joins the conversation, no longer queued, once the CLI takes it up', async () => {
    await busyChat();
    await live({ type: 'runhq:queued', uuid: 'q1', timestamp: '2026-09-10T16:21:34.000Z', message: { role: 'user', content: [{ type: 'text', text: 'also say hello' }] } });
    await live({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'first-done' }] } });
    await live({ type: 'user', uuid: 'q1', isReplay: true, message: { role: 'user', content: 'also say hello' } });

    expect(screen.getAllByText('also say hello')).toHaveLength(1);
    expect(screen.queryByText('Queued')).toBeNull();
    const message = screen.getByText('also say hello');
    const working = screen.getByText('Claude is working…');
    expect(message.compareDocumentPosition(working) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('offers Send, not Stop, once there is something typed — and Stop again when it is cleared', async () => {
    const textarea = await busyChat();
    expect(screen.getByTitle('Stop')).toBeTruthy();
    expect(screen.queryByTitle('Send')).toBeNull();

    // Typed words are a message waiting to go; the one button is for sending
    // them, on a phone as much as with Enter on a keyboard.
    fireEvent.change(textarea, { target: { value: 'also say hello' } });
    expect(screen.queryByTitle('Stop')).toBeNull();
    const sendButton = screen.getByTitle('Send') as HTMLButtonElement;
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    await waitFor(() => expect(claudeCode.send).toHaveBeenCalledWith('claude-1', 'also say hello', NAMED_SEND));

    // Sent and emptied: the turn is still running, so Stop is back.
    await waitFor(() => expect(screen.getByTitle('Stop')).toBeTruthy());
    expect(screen.queryByTitle('Send')).toBeNull();
  });

  it('stops the turn on Esc, as the terminal does, keeping whatever is typed', async () => {
    const textarea = await busyChat();
    // The hint promises a key only while the key would reach the composer.
    expect(screen.queryByText('· esc to interrupt')).toBeNull();
    act(() => textarea.focus());
    expect(screen.getByText('· esc to interrupt')).toBeTruthy();

    fireEvent.change(textarea, { target: { value: 'half a thought' } });
    fireEvent.keyDown(textarea, { key: 'Escape' });

    expect(claudeCode.interrupt).toHaveBeenCalledWith('claude-1');
    expect(textarea.value).toBe('half a thought');
  });

  it('keeps the keyboard in the composer when Send and Stop swap under the click', async () => {
    const textarea = await busyChat();
    fireEvent.change(textarea, { target: { value: 'also say hello' } });
    const sendButton = screen.getByTitle('Send');
    act(() => sendButton.focus());
    fireEvent.click(sendButton);
    await waitFor(() => expect(claudeCode.send).toHaveBeenCalledWith('claude-1', 'also say hello', NAMED_SEND));

    // Stop replaced Send; Esc must still reach the turn, as after Enter.
    await waitFor(() => expect(screen.getByTitle('Stop')).toBeTruthy());
    expect(document.activeElement).toBe(textarea);
    expect(screen.getByText('· esc to interrupt')).toBeTruthy();
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(claudeCode.interrupt).toHaveBeenCalledWith('claude-1');

    act(() => screen.getByTitle('Stop').focus());
    fireEvent.click(screen.getByTitle('Stop'));
    expect(document.activeElement).toBe(textarea);
  });

  it('leaves Esc to the IME while a word is being composed', async () => {
    const textarea = await busyChat();
    fireEvent.keyDown(textarea, { key: 'Escape', isComposing: true });
    // Safari has already ended the composition by its keydown: keyCode 229.
    fireEvent.keyDown(textarea, { key: 'Escape', keyCode: 229 });
    expect(claudeCode.interrupt).not.toHaveBeenCalled();
  });

  it('does nothing on Esc when no turn is running', async () => {
    installServer();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live({ type: 'result', subtype: 'success', is_error: false });

    expect(screen.queryByText('· esc to interrupt')).toBeNull();
    fireEvent.keyDown(screen.getByLabelText('Message Claude Code'), { key: 'Escape' });
    expect(claudeCode.interrupt).not.toHaveBeenCalled();
  });

  it('is the next turn, never "Queued", when nothing was running (the CLI starts on it at once)', async () => {
    installServer();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live({ type: 'result', subtype: 'success', is_error: false });
    await live({ type: 'runhq:queued', uuid: 'q1', timestamp: '2026-09-10T16:21:34.000Z', message: { role: 'user', content: [{ type: 'text', text: 'say hello' }] } });

    expect(screen.queryByText('Queued')).toBeNull();
    const message = screen.getByText('say hello');
    const working = screen.getByText('Claude is working…');
    expect(message.compareDocumentPosition(working) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // The echo (0.9–2.7s later on 2.1.267) confirms it; it is not drawn twice.
    await live({ type: 'user', uuid: 'q1', isReplay: true, message: { role: 'user', content: 'say hello' } });
    expect(screen.getAllByText('say hello')).toHaveLength(1);
    expect(screen.queryByText('Queued')).toBeNull();
  });

  it('says so when the session ended before the CLI took it up', async () => {
    await busyChat();
    await live({ type: 'runhq:queued', uuid: 'q1', timestamp: '2026-09-10T16:21:34.000Z', message: { role: 'user', content: [{ type: 'text', text: 'also say hello' }] } });
    await live({ type: 'runhq:exited', code: 1 });

    expect(screen.getByText('also say hello')).toBeTruthy();
    expect(screen.queryByText('Queued')).toBeNull();
    expect(screen.getByText('Not delivered')).toBeTruthy();
  });
});

describe('ClaudeCodeViewport — work running in the background', () => {
  // As the terminal lists it under its input: a backgrounded command, a
  // subagent and what it is doing, each with how long it has been running.
  // Event shapes captured on 2.1.267; `runhqAt` is the server's stamp.
  async function chat() {
    installServer();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
  }

  it('lists background work with its elapsed time, ticking', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await chat();
      const now = Date.now();
      await live({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Run the full test suite' }, { task_id: 'a1', task_type: 'local_agent', description: 'count files' }], runhqAt: now - 65_000 });
      await live({ type: 'system', subtype: 'task_progress', task_id: 'a1', description: 'Running ls /tmp | wc -l', subagent_type: 'Explore', last_tool_name: 'Bash', runhqAt: now });

      expect(screen.getByText('Run the full test suite')).toBeTruthy();
      expect(screen.getByText('count files')).toBeTruthy();
      expect(screen.getByText('Running ls /tmp | wc -l')).toBeTruthy();
      expect(screen.getAllByText('1m 5s')).toHaveLength(2);

      await act(async () => { vi.advanceTimersByTime(2_000); });
      expect(screen.getAllByText('1m 7s')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows nothing when nothing runs in the background', async () => {
    await chat();
    await live({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Run the full test suite' }], runhqAt: Date.now() });
    expect(screen.getByText('Run the full test suite')).toBeTruthy();
    await live({ type: 'system', subtype: 'background_tasks_changed', tasks: [], runhqAt: Date.now() });
    expect(screen.queryByText('Run the full test suite')).toBeNull();
  });
});

describe('ClaudeCodeViewport — the composer fits what is typed', () => {
  async function composer() {
    installServer();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    return screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
  }

  it('starts two lines tall, not one', async () => {
    const input = await composer();
    expect(input.rows).toBe(2);
  });

  it('grows with the message instead of scrolling one visible line', async () => {
    const input = await composer();
    // jsdom lays nothing out: stand in for the browser's measure of the content.
    let contentHeight = 40;
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => contentHeight });
    contentHeight = 120;
    await act(async () => {
      fireEvent.change(input, { target: { value: 'Add monitoring\nBut: 95% of "no root cause"\nthird line\nfourth\nfifth' } });
    });
    expect(input.style.height).toBe('120px');
  });
});

describe('ClaudeCodeViewport — ↑ and ↓ recall earlier messages, as in the terminal', () => {
  // A conversation as the transcript replays it: two of the person's messages
  // with Claude's replies between, plus one the CLI filed on their behalf.
  const replay: ClaudeStreamEvent[] = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'fix the bug' } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: 'now the tests' } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Green.' }], stop_reason: 'end_turn' } },
    { type: 'user', uuid: 'u3', message: { role: 'user', content: '[Request interrupted by user]' } },
  ];

  async function composer(events: ClaudeStreamEvent[] = replay) {
    installServer(events);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    return screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
  }

  const type = async (input: HTMLTextAreaElement, text: string) => {
    await act(async () => {
      fireEvent.change(input, { target: { value: text } });
    });
  };
  /** Press a key with the caret at `caret` (the end, by default). */
  const press = async (input: HTMLTextAreaElement, key: string, caret = input.value.length) => {
    input.setSelectionRange(caret, caret);
    let defaultPrevented = false;
    await act(async () => {
      defaultPrevented = !fireEvent.keyDown(input, { key });
    });
    return defaultPrevented;
  };

  it('↑ brings back the last message, then the one before; ↓ walks forward again', async () => {
    const input = await composer();
    expect(await press(input, 'ArrowUp')).toBe(true);
    expect(input.value).toBe('now the tests');
    // Ready to send or amend: the caret is at the end, not the start.
    expect(input.selectionStart).toBe('now the tests'.length);
    await press(input, 'ArrowUp');
    expect(input.value).toBe('fix the bug');
    await press(input, 'ArrowDown');
    expect(input.value).toBe('now the tests');
  });

  it('stops at the oldest message, and the key then does what it normally does', async () => {
    const input = await composer();
    await press(input, 'ArrowUp');
    await press(input, 'ArrowUp');
    expect(await press(input, 'ArrowUp')).toBe(false);
    expect(input.value).toBe('fix the bug');
  });

  it('never offers what the CLI filed on the person\'s behalf, or what Claude said', async () => {
    const input = await composer();
    await press(input, 'ArrowUp');
    await press(input, 'ArrowUp');
    await press(input, 'ArrowUp');
    expect(input.value).toBe('fix the bug');
    // The status line is on screen — it is just not something they typed.
    expect(screen.getByText('Request interrupted by user')).toBeTruthy();
  });

  it('↓ past the newest message gives back what was being typed', async () => {
    const input = await composer();
    await type(input, 'half a thou');
    await press(input, 'ArrowUp');
    expect(input.value).toBe('now the tests');
    await press(input, 'ArrowDown');
    expect(input.value).toBe('half a thou');
    // Nothing newer than the draft: ↓ falls through.
    expect(await press(input, 'ArrowDown')).toBe(false);
  });

  it('keeps moving the caret inside a multi-line draft; recalls only from its first line', async () => {
    const input = await composer();
    await type(input, 'first line\nsecond line');
    // On the second line: ↑ is the browser's, moving the caret up.
    expect(await press(input, 'ArrowUp', input.value.length)).toBe(false);
    expect(input.value).toBe('first line\nsecond line');
    // On the first line: ↑ recalls.
    expect(await press(input, 'ArrowUp', 3)).toBe(true);
    expect(input.value).toBe('now the tests');
  });

  it('leaves a selection, and a modified arrow, to the browser', async () => {
    const input = await composer();
    await type(input, 'draft');
    input.setSelectionRange(0, 5);
    await act(async () => {
      fireEvent.keyDown(input, { key: 'ArrowUp' });
    });
    expect(input.value).toBe('draft');
    input.setSelectionRange(5, 5);
    await act(async () => {
      fireEvent.keyDown(input, { key: 'ArrowUp', shiftKey: true });
    });
    expect(input.value).toBe('draft');
  });

  it('editing a recalled message ends browsing: the next ↑ starts from the newest again', async () => {
    const input = await composer();
    await press(input, 'ArrowUp');
    await press(input, 'ArrowUp');
    expect(input.value).toBe('fix the bug');
    await type(input, 'fix the bug properly');
    await press(input, 'ArrowUp');
    expect(input.value).toBe('now the tests');
  });

  it('a message sent from here is the next thing ↑ brings back', async () => {
    const input = await composer();
    await type(input, 'and lint');
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    await waitFor(() => expect(claudeCode.send).toHaveBeenCalled());
    await live({ type: 'runhq:queued', uuid: 'q1', timestamp: '2026-09-10T16:21:34.000Z', message: { role: 'user', content: [{ type: 'text', text: 'and lint' }] } });
    expect(input.value).toBe('');
    await press(input, 'ArrowUp');
    expect(input.value).toBe('and lint');
    await press(input, 'ArrowUp');
    expect(input.value).toBe('now the tests');
  });

  it('recalling the words already in the box still moves the caret to their end', async () => {
    const input = await composer();
    await type(input, 'now the tests');
    expect(await press(input, 'ArrowUp', 0)).toBe(true);
    expect(input.value).toBe('now the tests');
    expect(input.selectionStart).toBe('now the tests'.length);
    // And it is that entry, so the next ↑ is the one before it.
    await press(input, 'ArrowUp');
    expect(input.value).toBe('fix the bug');
  });

  it('offers nothing while a question is open: what is typed there is the answer, not a prompt', async () => {
    const input = await composer();
    await live({ type: 'assistant', message: { id: 'm9', content: [{ type: 'tool_use', id: 'toolu_q1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which environment?', header: 'Env', multiSelect: false, options: [{ label: 'Staging', description: 'x' }, { label: 'Production', description: 'y' }] }] } }] } });
    await live({ type: 'runhq:ask', toolUseId: 'toolu_q1', toolName: 'AskUserQuestion' });
    expect(await press(input, 'ArrowUp')).toBe(false);
    expect(input.value).toBe('');
  });

  it('has nothing to recall in a fresh conversation, so ↑ falls through', async () => {
    const input = await composer([]);
    expect(await press(input, 'ArrowUp')).toBe(false);
    expect(input.value).toBe('');
  });
});

describe('ClaudeCodeViewport — ↑ takes queued messages back into the composer, as in the terminal', () => {
  // A turn in flight (a tool running), so what is sent now waits in the queue.
  const working: ClaudeStreamEvent[] = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'fix the bug' } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 60' } }] } },
  ];
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const queued = (uuid: string, content: unknown[]): ClaudeStreamEvent => ({
    type: 'runhq:queued', uuid, timestamp: '2026-10-15T10:00:00.000Z', message: { role: 'user', content },
  });

  async function composer(opts: { coder?: 'claude' | 'codex'; withdraw?: (uuid: string) => { success: boolean; withdrawn?: boolean; error?: string } } = {}) {
    installServer(working);
    if (opts.coder === 'codex') {
      claudeCode.connect.mockResolvedValue({ success: true, events: working, claudeSessionId: 'th-1', cwd: '/proj', resumed: false, coder: 'codex' });
    }
    const withdraw = vi.fn(async (_id: string, uuid: string) => {
      const answer = opts.withdraw?.(uuid) ?? { success: true, withdrawn: true };
      // The server announces what it withdrew, to every viewer.
      if (answer.withdrawn) emit?.({ instanceId: 'claude-1', event: { type: 'runhq:withdrawn', uuid } });
      return answer;
    });
    (claudeCode as unknown as { withdraw: typeof withdraw }).withdraw = withdraw;
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    const label = opts.coder === 'codex' ? /Message Codex/ : 'Message Claude Code';
    const input = await screen.findByLabelText(label) as HTMLTextAreaElement;
    return { input, withdraw };
  }

  const press = async (input: HTMLTextAreaElement, key: string, caret = input.value.length) => {
    input.setSelectionRange(caret, caret);
    let defaultPrevented = false;
    await act(async () => {
      defaultPrevented = !fireEvent.keyDown(input, { key });
    });
    return defaultPrevented;
  };

  it('gives back every queued message, oldest first, ahead of what is typed — and they leave the queue', async () => {
    const { input, withdraw } = await composer();
    await live(queued('q1', [{ type: 'text', text: 'also lint' }]));
    await live(queued('q2', [{ type: 'text', text: 'and push' }]));
    expect(screen.getAllByText('Queued')).toHaveLength(2);
    await act(async () => {
      fireEvent.change(input, { target: { value: 'then deploy' } });
    });

    expect(await press(input, 'ArrowUp', 0)).toBe(true);
    await waitFor(() => expect(input.value).toBe('also lint\nand push\nthen deploy'));
    expect(withdraw.mock.calls.map((c) => c[1])).toEqual(['q1', 'q2']);
    expect(input.selectionStart).toBe(input.value.length);
    expect(screen.queryByText('Queued')).toBeNull();
    expect(screen.queryByText('also lint')).toBeNull();
  });

  it('gives back a queued picture as an attachment, so sending again sends it', async () => {
    const { input } = await composer();
    await live(queued('q1', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]));
    await press(input, 'ArrowUp');
    await waitFor(() => expect(screen.getByLabelText('Remove Queued image 1')).toBeTruthy());
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    await waitFor(() => expect(claudeCode.send).toHaveBeenCalledWith('claude-1', [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    ], NAMED_SEND));
  });

  it('leaves a message the coder took up meanwhile where it is — never both sent and in the composer', async () => {
    const { input, withdraw } = await composer({ withdraw: (uuid) => ({ success: true, withdrawn: uuid === 'q2' }) });
    await live(queued('q1', [{ type: 'text', text: 'already taken' }]));
    await live(queued('q2', [{ type: 'text', text: 'still waiting' }]));
    await press(input, 'ArrowUp');
    await waitFor(() => expect(input.value).toBe('still waiting'));
    expect(withdraw).toHaveBeenCalledTimes(2);
    expect(screen.getByText('already taken')).toBeTruthy();
  });

  it('works the same for Codex', async () => {
    const { input, withdraw } = await composer({ coder: 'codex' });
    await live(queued('q1', [{ type: 'text', text: 'also lint' }]));
    await press(input, 'ArrowUp');
    await waitFor(() => expect(input.value).toBe('also lint'));
    expect(withdraw).toHaveBeenCalledWith('claude-1', 'q1');
  });

  it('with nothing queued, ↑ is the prompt history as before', async () => {
    const { input, withdraw } = await composer();
    await press(input, 'ArrowUp');
    expect(input.value).toBe('fix the bug');
    expect(withdraw).not.toHaveBeenCalled();
  });
});

/**
 * The CLI's interactive question, end to end through the chat.
 *
 * The events below are the ones the server actually emits for a question (a
 * normal `tool_use` block, then the `runhq:ask` that says a turn is blocked on
 * it), and the payloads asserted are the ones `claude:answer` puts on the wire.
 * See server/src/services/claudeSessions/questionAsk.ts.
 */
describe('ClaudeCodeViewport — interactive questions', () => {
  const TWO_QUESTIONS = {
    questions: [
      {
        question: 'Which languages do you like?',
        header: 'Languages',
        multiSelect: true,
        options: [
          { label: 'TypeScript', description: 'Typed JavaScript' },
          { label: 'Python', description: 'Scripting and backend' },
        ],
      },
      {
        question: 'Where should it deploy?',
        header: 'Deploy',
        multiSelect: false,
        options: [{ label: 'Fly.io', description: 'Machines' }, { label: 'Vercel', description: 'Edge' }],
      },
    ],
  };
  const ONE_QUESTION = {
    questions: [
      {
        question: 'What is your favourite colour?',
        header: 'Colour',
        multiSelect: false,
        options: [{ label: 'Blue', description: 'Cool and calm' }, { label: 'Red', description: 'Bold and warm' }],
      },
    ],
  };

  const askedBy = (input: unknown, id = 'toolu_q1') => ({
    type: 'assistant',
    message: { id: 'm1', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input }] },
  }) as ClaudeStreamEvent;

  it('draws the options and answers the CLI with the labels the person tapped', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    await live(askedBy(TWO_QUESTIONS));
    await live({ type: 'runhq:ask', toolUseId: 'toolu_q1', toolName: 'AskUserQuestion' });

    // One question at a time behind a tab strip, like the terminal: the first
    // question is open, the second is a tab, not yet on screen.
    expect(screen.getByText('Which languages do you like?')).toBeTruthy();
    expect(screen.queryByText('Where should it deploy?')).toBeNull();
    expect(screen.getByRole('button', { name: /Deploy/ })).toBeTruthy();
    // The description is what makes an option choosable by someone who does
    // not already know the answer.
    expect(screen.getByText('Typed JavaScript')).toBeTruthy();
    // A blocked turn is waiting for a person, not working.
    expect(screen.queryByText('Claude is working…')).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: /TypeScript/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Python/ }));
    // Multi-select does not advance on its own; move to the next tab.
    fireEvent.click(screen.getByRole('button', { name: /Deploy/ }));
    expect(screen.getByText('Where should it deploy?')).toBeTruthy();
    // A single-select pick advances to the Submit tab by itself.
    fireEvent.click(screen.getByRole('radio', { name: /Fly\.io/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Send answers/ }));
    });

    expect(claudeCode.answerQuestion).toHaveBeenCalledWith('claude-1', {
      toolUseId: 'toolu_q1',
      answers: {
        'Which languages do you like?': ['TypeScript', 'Python'],
        'Where should it deploy?': ['Fly.io'],
      },
    });
    expect(claudeCode.send).not.toHaveBeenCalled();
  });

  it('sends a lone single-choice answer on the tap — no second button to find', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live(askedBy(ONE_QUESTION));
    await live({ type: 'runhq:ask', toolUseId: 'toolu_q1' });

    expect(screen.queryByRole('button', { name: /Send answer/ })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('radio', { name: /Blue/ }));
    });
    expect(claudeCode.answerQuestion).toHaveBeenCalledWith('claude-1', {
      toolUseId: 'toolu_q1',
      answers: { 'What is your favourite colour?': ['Blue'] },
    });
  });

  it('routes what the person types into the answer — a message would queue behind a turn that cannot end', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live(askedBy(ONE_QUESTION));
    await live({ type: 'runhq:ask', toolUseId: 'toolu_q1' });

    const input = screen.getByLabelText('Message Claude Code');
    fireEvent.change(input, { target: { value: 'neither — surprise me' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(claudeCode.answerQuestion).toHaveBeenCalledWith('claude-1', {
      toolUseId: 'toolu_q1',
      response: 'neither — surprise me',
    });
    expect(claudeCode.send).not.toHaveBeenCalled();
  });

  it('lets the person close a question they do not want to answer', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live(askedBy(ONE_QUESTION));
    await live({ type: 'runhq:ask', toolUseId: 'toolu_q1' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    });
    expect(claudeCode.answerQuestion).toHaveBeenCalledWith('claude-1', { toolUseId: 'toolu_q1', dismiss: true });
  });

  it('collapses to one quiet line once answered, and says what was chosen', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live(askedBy(ONE_QUESTION));
    await live({ type: 'runhq:ask', toolUseId: 'toolu_q1' });
    await live({
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_q1',
          content: 'Your questions have been answered: "What is your favourite colour?"="Blue". You can now continue with these answers in mind.',
        }],
      },
    });

    expect(screen.queryByRole('radio', { name: /Blue/ })).toBeNull();
    expect(screen.getByText(/Colour: Blue/)).toBeTruthy();
  });

  it('a question replayed out of history is a record, not an invitation', async () => {
    // Exactly what a reload sees: the tool call and its result out of the
    // transcript, and no `runhq:ask` because no process is blocked on it.
    installServer([
      askedBy(ONE_QUESTION),
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_q1', content: 'The user responded: you pick' }] },
      } as ClaudeStreamEvent,
      { type: 'runhq:history' } as ClaudeStreamEvent,
    ]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    await waitFor(() => expect(screen.getByText(/you replied “you pick”/)).toBeTruthy());
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();
  });

  it('an unanswered question from a dead process does not present as answerable', async () => {
    installServer([askedBy(ONE_QUESTION), { type: 'runhq:history' } as ClaudeStreamEvent]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    await waitFor(() => expect(screen.getByText(/Asked a question/)).toBeTruthy());
    expect(screen.queryByRole('radio')).toBeNull();
  });
});

describe('ClaudeCodeViewport — typing tells the server the person is at work on this job', () => {
  // The terminal signals every keystroke (xterm.onKey → terminal:user_input),
  // which is why a terminal coder's job shows "working" the moment its person
  // starts typing. The chat composer is the same surface for a chat coder, so
  // its keystrokes carry the same signal — and until they did, a chat-mode job
  // sat on the needs_help icon until the message was actually sent.
  async function composer() {
    installServer();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    return screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
  }
  const type = async (input: HTMLTextAreaElement, text: string) => {
    await act(async () => {
      fireEvent.change(input, { target: { value: text } });
    });
  };

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('signals the first keystroke at once, for this conversation', async () => {
    const input = await composer();
    expect(claudeCode.signalUserInput).not.toHaveBeenCalled();
    await type(input, 's');
    expect(claudeCode.signalUserInput).toHaveBeenCalledTimes(1);
    expect(claudeCode.signalUserInput).toHaveBeenCalledWith('claude-1');
  });

  it('does not repeat the signal for every key of a burst, but does once a second has passed', async () => {
    const input = await composer();
    await type(input, 's');
    await type(input, 'sd');
    await type(input, 'sdf');
    expect(claudeCode.signalUserInput).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await type(input, 'sdfs');
    expect(claudeCode.signalUserInput).toHaveBeenCalledTimes(2);
  });
});

describe('ClaudeCodeViewport — dictation into the composer', () => {
  beforeEach(installFakeSpeechRecognition);
  afterEach(uninstallFakeSpeechRecognition);
  const w = speechWindow;

  async function composer() {
    installServer();
    // The account panel (one test opens it) asks the workspace who is signed in.
    Object.assign(claudeCode, {
      loginStatus: vi.fn().mockResolvedValue({ success: true, status: { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', email: 'me@example.com', apiKeySource: null, apiProvider: 'firstParty' }, login: { phase: 'idle' } }),
    });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    return { input: screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement };
  }
  const type = async (input: HTMLTextAreaElement, text: string) => {
    await act(async () => {
      fireEvent.change(input, { target: { value: text } });
    });
  };
  /** A real mouse click focuses the button first; jsdom's does not. */
  const press = async (name: { pressed?: boolean } = {}) => {
    const button = screen.getByRole('button', { name: 'Dictate', ...name });
    button.focus();
    await act(async () => {
      fireEvent.click(button);
    });
  };
  const hear = async (segments: Array<{ text: string; final: boolean }>) => {
    await act(async () => {
      FakeRecognition.instances[0].results(segments);
    });
  };

  it('offers a Dictate button beside the model menu, before Send', async () => {
    await composer();
    const dictate = screen.getByRole('button', { name: 'Dictate' });
    expect(dictate.hasAttribute('disabled')).toBe(false);
    const row = dictate.parentElement!;
    const order = Array.from(row.querySelectorAll('[aria-label]')).map((el) => el.getAttribute('aria-label'));
    expect(order.indexOf('Dictate')).toBeGreaterThan(order.findIndex((l) => l?.startsWith('Model:')));
    expect(order.indexOf('Dictate')).toBeLessThan(order.indexOf('Send'));
  });

  it('is offered as unavailable, with the reason, where the browser cannot dictate', async () => {
    delete w.SpeechRecognition;
    await composer();
    const dictate = screen.getByRole('button', { name: 'Dictate' });
    expect(dictate.hasAttribute('disabled')).toBe(true);
    expect(dictate.getAttribute('title')).toMatch(/not available in this browser/i);
  });

  it('puts the spoken words after what was typed, as they are recognised', async () => {
    const { input } = await composer();
    await type(input, 'Fix the');
    await press();
    expect(FakeRecognition.instances[0].start).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Dictate', pressed: true })).toBeTruthy();
    await hear([{ text: 'login', final: false }]);
    expect(input.value).toBe('Fix the login');
    await hear([{ text: 'login bug', final: true }, { text: 'on the', final: false }]);
    expect(input.value).toBe('Fix the login bug on the');
    // The textarea keeps focus, so Enter still sends what was dictated.
    expect(document.activeElement).toBe(input);
  });

  it('a second press stops, and the recognizer\'s last words still land', async () => {
    const { input } = await composer();
    await press();
    await press({ pressed: true });
    const rec = FakeRecognition.instances[0];
    expect(rec.stop).toHaveBeenCalledTimes(1);
    // The click landed on the button; the caret goes back to the field so
    // Enter sends rather than starting another session.
    expect(document.activeElement).toBe(input);
    await hear([{ text: 'all done', final: true }]);
    await act(async () => {
      rec.onend?.();
    });
    expect(input.value).toBe('all done');
    expect(screen.getByRole('button', { name: 'Dictate', pressed: false })).toBeTruthy();
  });

  it('a later session goes after the earlier one\'s words, not over them', async () => {
    const { input } = await composer();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    });
    await hear([{ text: 'one', final: true }]);
    await act(async () => {
      FakeRecognition.instances[0].onend?.();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    });
    await act(async () => {
      FakeRecognition.instances[1].results([{ text: 'two', final: false }]);
    });
    expect(input.value).toBe('one two');
  });

  it('ends when the session does: a field that cannot be sent from must not keep the microphone', async () => {
    await composer();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    });
    await live({ type: 'runhq:exited', code: 0 });
    expect(FakeRecognition.instances[0].abort).toHaveBeenCalledTimes(1);
  });

  it('ends when the account panel replaces the composer', async () => {
    await composer();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    });
    await hear([{ text: '/logout', final: false }]);
    const rec = FakeRecognition.instances[0];
    // Enter is Stop then Send: the recognizer ends, and what it heard is the command.
    await act(async () => {
      fireEvent.keyDown(screen.getByLabelText('Message Claude Code'), { key: 'Enter' });
    });
    expect(rec.stop).toHaveBeenCalledTimes(1);
    await act(async () => {
      rec.onend?.();
    });
    expect(await screen.findByText('Sign the workspace out of Claude?')).toBeTruthy();
    expect(FakeRecognition.instances).toHaveLength(1);
  });

  it('typing with the mic on keeps it listening: what was typed stays, what is said next follows it', async () => {
    const { input } = await composer();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    });
    await hear([{ text: 'something heard', final: false }]);
    await type(input, 'typed instead');
    const rec = FakeRecognition.instances[0];
    expect(rec.abort).not.toHaveBeenCalled();
    expect(input.value).toBe('typed instead');
    await hear([{ text: 'something heard', final: true }, { text: 'late words', final: true }]);
    expect(input.value).toBe('typed instead late words');
    expect(screen.getByRole('button', { name: 'Dictate', pressed: true })).toBeTruthy();
  });

  it('words said after an edit inside the sentence still being heard keep appearing', async () => {
    const { input } = await composer();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    });
    await hear([{ text: 'Hi, can you listen to me?', final: false }]);
    await type(input, 'Hi, can you ohhh listen to me?');
    await hear([{ text: 'Hi, can you listen to me? What about this', final: false }]);
    expect(input.value).toBe('Hi, can you ohhh listen to me? What about this');
  });

  it('sending mid-dictation stops it first, then sends everything that was said', async () => {
    const { input } = await composer();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    });
    await hear([{ text: 'ship', final: false }]);
    const rec = FakeRecognition.instances[0];
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    // Stopped as the mic button stops it: the words in flight still land.
    expect(rec.stop).toHaveBeenCalledTimes(1);
    expect(rec.abort).not.toHaveBeenCalled();
    expect(claudeCode.send).not.toHaveBeenCalled();
    // The press registered: Send spins while the last words land.
    expect(screen.getByRole('button', { name: 'Send' }).querySelector('.animate-spin')).toBeTruthy();
    // A second Send while the last words land sends nothing more.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    });
    await act(async () => {
      rec.results([{ text: 'ship it today', final: true }]);
      rec.end();
    });
    await waitFor(() => expect(claudeCode.send).toHaveBeenCalledWith('claude-1', 'ship it today', NAMED_SEND));
    expect(claudeCode.send).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Dictate', pressed: false })).toBeTruthy();
  });

  it('while dictating into an empty composer the button is Send, not Stop', async () => {
    await composer();
    // Claude at work: an empty composer's button is Stop.
    await live({ type: 'user', uuid: 'u0', isReplay: true, message: { role: 'user', content: 'run the long thing' } });
    await live({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 6' } }] } });
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    });
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('spoken words tell the server the person is at work here, as keystrokes do', async () => {
    await composer();
    await press();
    expect(claudeCode.signalUserInput).not.toHaveBeenCalled();
    await hear([{ text: 'hello', final: false }]);
    expect(claudeCode.signalUserInput).toHaveBeenCalledWith('claude-1');
  });

  it('recalling an earlier prompt with ↑ ends the dictation, like any other edit', async () => {
    installServer([
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'earlier prompt' }] } } as unknown as ClaudeStreamEvent,
      { type: 'runhq:history' } as ClaudeStreamEvent,
    ]);
    Object.assign(claudeCode, {
      loginStatus: vi.fn().mockResolvedValue({ success: true, status: { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', email: 'me@example.com', apiKeySource: null, apiProvider: 'firstParty' }, login: { phase: 'idle' } }),
    });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    const input = screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
    await press();
    await hear([{ text: 'something heard', final: false }]);
    await act(async () => {
      fireEvent.keyDown(input, { key: 'ArrowUp' });
    });
    expect(input.value).toBe('earlier prompt');
    expect(FakeRecognition.instances[0].abort).toHaveBeenCalledTimes(1);
    await hear([{ text: 'late words', final: true }]);
    expect(input.value).toBe('earlier prompt');
  });

  it('explains a blocked microphone in the composer\'s error strip, dismissably', async () => {
    await composer();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    });
    const rec = FakeRecognition.instances[0];
    await act(async () => {
      rec.onerror?.({ error: 'not-allowed', message: '' });
      rec.onend?.();
    });
    expect(screen.getByText(/microphone access is blocked/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Dictate', pressed: false })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    });
    expect(screen.queryByText(/microphone access is blocked/i)).toBeNull();
  });
});

describe('ClaudeCodeViewport — a Codex conversation\'s chips', () => {
  // The CLI's own catalog, as the server reads it from ~/.codex/models_cache.json.
  const models = [
    { value: 'default', resolvedModel: 'gpt-5.6-sol', displayName: 'Default', description: 'GPT-5.6-Sol · Balanced', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { value: 'gpt-6-astra', resolvedModel: 'gpt-6-astra', displayName: 'GPT-6-Astra', description: 'Most capable', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  ];
  async function codexChat() {
    installServer();
    const setPermissionMode = vi.fn().mockResolvedValue({ success: true });
    const setModel = vi.fn().mockResolvedValue({ success: true });
    const setEffort = vi.fn().mockResolvedValue({ success: true });
    Object.assign((window as unknown as { server: { claudeCode: Record<string, unknown> } }).server.claudeCode, { setPermissionMode, setModel, setEffort });
    const onRestartWith = vi.fn();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onRestart={() => {}} onRestartWith={onRestartWith} />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live({ type: 'runhq:session', coder: 'codex', claudeSessionId: '', cwd: '/proj', resumed: false, kind: 'process', terminalId: null } as ClaudeStreamEvent);
    await live({ type: 'runhq:settings', model: null, permissionMode: 'danger-full-access', effort: 'high', models } as ClaudeStreamEvent);
    return { setPermissionMode, setModel, setEffort, onRestartWith };
  }

  function codexLoginApi(status: { loggedIn: boolean; authMode?: string; email?: string }) {
    const codexLogin = {
      status: vi.fn().mockResolvedValue({ success: true, status: { authMode: null, email: null, planType: null, apiKeyHint: null, ...status }, login: { phase: 'idle' } }),
      start: vi.fn().mockResolvedValue({ success: true, login: { phase: 'awaiting-approval', method: 'chatgpt', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345', expiresAt: null } }),
      cancel: vi.fn(),
      logout: vi.fn(),
    };
    Object.assign((window as unknown as { server: { claudeCode: Record<string, unknown> } }).server.claudeCode, { codexLogin });
    return codexLogin;
  }

  it('names Codex, not Claude, while a Codex turn is working', async () => {
    await codexChat();
    await live({ type: 'user', uuid: 'u0', isReplay: true, message: { role: 'user', content: 'run the long thing' } });
    await live({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 6' } }] } });
    expect(screen.getByText('Codex is working…')).toBeTruthy();
    expect(screen.queryByText('Claude is working…')).toBeNull();
  });

  it('signs a Codex session in from the chat — the Codex panel, not a terminal instruction', async () => {
    await codexChat();
    const codexLogin = codexLoginApi({ loggedIn: false });
    await live({ type: 'runhq:auth_required', message: 'Codex is not signed in on this workspace.' } as ClaudeStreamEvent);
    expect(await screen.findByText('Sign in to Codex to start')).toBeTruthy();
    expect(screen.queryByText('Sign in to Claude')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('Sign in with ChatGPT')); });
    expect(codexLogin.start).toHaveBeenCalledWith('chan-1', 'chatgpt');
    expect(await screen.findByText('ABCD-12345')).toBeTruthy();
  });

  it('answers /login in a Codex chat with the Codex account, and hints in its name', async () => {
    await codexChat();
    const codexLogin = codexLoginApi({ loggedIn: true, authMode: 'chatgpt', email: 'me@example.com' });
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    input.focus();
    await act(async () => { fireEvent.change(input, { target: { value: '/logi' } }); });
    const list = screen.getByRole('listbox', { name: 'Commands' });
    expect(within(list).getAllByRole('option')[0].textContent).toContain('Sign in to Codex');
    await act(async () => { fireEvent.change(input, { target: { value: '/login' } }); });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(claudeCode.send).not.toHaveBeenCalled();
    expect(await screen.findByText('Switch the workspace to another Codex account')).toBeTruthy();
    expect(codexLogin.status).toHaveBeenCalledWith('chan-1');
  });

  it('names the sandbox in Codex\'s own words, and changes it in place', async () => {
    const { setPermissionMode } = await codexChat();
    const chip = screen.getByLabelText('Sandbox: Full access');
    expect(chip.textContent).toContain('Full access');
    fireEvent.click(chip);
    const items = screen.getAllByRole('menuitem').map((i) => i.textContent);
    expect(items.some((t) => t?.startsWith('Read only'))).toBe(true);
    expect(items.some((t) => t?.startsWith('Workspace write'))).toBe(true);
    expect(items.some((t) => t?.startsWith('Ask before acting'))).toBe(false);
    fireEvent.click(screen.getAllByRole('menuitem').find((i) => i.textContent?.startsWith('Workspace write'))!);
    await waitFor(() => expect(setPermissionMode).toHaveBeenCalledWith('claude-1', 'workspace-write'));
  });

  it('lists the catalog\'s models and changes effort in place — no restart, unlike Claude', async () => {
    const { setModel, setEffort, onRestartWith } = await codexChat();
    const trigger = screen.getByLabelText('Model: Default, high');
    fireEvent.click(trigger);
    const items = () => screen.getAllByRole('menuitem');
    expect(items().some((i) => i.textContent?.startsWith('GPT-6-Astra'))).toBe(true);
    // Codex's levels, from the catalog — including one Claude does not have.
    expect(items().some((i) => i.textContent?.startsWith('Ultra'))).toBe(true);
    expect(screen.getByText('Effort applies from your next message.')).toBeTruthy();
    fireEvent.click(items().find((i) => i.textContent?.startsWith('Medium'))!);
    await waitFor(() => expect(setEffort).toHaveBeenCalledWith('claude-1', 'medium'));
    expect(onRestartWith).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('Model: Default, high'));
    fireEvent.click(items().find((i) => i.textContent?.startsWith('GPT-6-Astra'))!);
    await waitFor(() => expect(setModel).toHaveBeenCalledWith('claude-1', 'gpt-6-astra'));
  });
});

describe('ClaudeCodeViewport — the conversation survives the socket', () => {
  const history: ClaudeStreamEvent[] = [
    { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'fix the header' }] } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'The header is fixed.' }] } },
  ];
  let reconnect: (() => void) | null;
  beforeEach(() => {
    reconnect = null;
    installServer(history);
    (window as unknown as { server: Record<string, unknown> }).server.connection = {
      onConnected: vi.fn((cb: () => void) => {
        reconnect = cb;
        return () => { reconnect = null; };
      }),
    };
  });

  it('loads the conversation once the socket is back, when it opened while the socket was down', async () => {
    // Opened in the gap a reconnect leaves (a phone back from the background,
    // a view switch mid-blip): there is no socket to ask for the replay.
    claudeCode.connect.mockResolvedValueOnce({ success: false, error: 'Not connected' });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalledTimes(1));
    // Never the empty-conversation greeting: nothing was loaded, not "nothing was said".
    await waitFor(() => expect(screen.getByText(/Couldn't load this conversation/)).toBeTruthy());
    expect(screen.queryByText(/anything about this project/)).toBeNull();

    await act(async () => { reconnect?.(); });
    await waitFor(() => expect(screen.getByText('The header is fixed.')).toBeTruthy());
    expect(claudeCode.connect).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Couldn't load this conversation/)).toBeNull();
  });

  it('can be retried by hand', async () => {
    claudeCode.connect.mockResolvedValueOnce({ success: false, error: 'Request timed out' });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText(/Request timed out/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    await waitFor(() => expect(screen.getByText('The header is fixed.')).toBeTruthy());
  });

  it('re-reads the replay after a reconnect without blanking what is on screen, and renders each turn once', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText('The header is fixed.')).toBeTruthy());

    // While the socket was down the conversation moved on; the live stream
    // never carried it, only the replay does.
    const later: ClaudeStreamEvent[] = [...history, { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'And the footer.' }] } }];
    let answer!: (v: unknown) => void;
    claudeCode.connect.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await act(async () => { reconnect?.(); });
    // Still showing what it had while the replay is in flight.
    expect(screen.getByText('The header is fixed.')).toBeTruthy();
    await act(async () => { answer({ success: true, events: later, claudeSessionId: 'cs-1' }); });

    await waitFor(() => expect(screen.getByText('And the footer.')).toBeTruthy());
    expect(screen.getAllByText('The header is fixed.')).toHaveLength(1);
  });
});

/**
 * A long conversation is read newest page first (see attachClaudeReplay): the
 * last exchange is drawn at once, what came before follows in the background.
 */
describe('ClaudeCodeViewport — a long conversation loads its newest messages first', () => {
  const older: ClaudeStreamEvent[] = [
    { type: 'user', uuid: 'u1', runhqSeq: 0, message: { content: [{ type: 'text', text: 'fix the header' }] } },
    { type: 'assistant', runhqSeq: 1, message: { id: 'm1', content: [{ type: 'text', text: 'The header is fixed.' }] } },
  ];
  const newest: ClaudeStreamEvent[] = [
    { type: 'user', uuid: 'u2', runhqSeq: 2, message: { content: [{ type: 'text', text: 'now the footer' }] } },
    { type: 'assistant', runhqSeq: 3, message: { id: 'm2', content: [{ type: 'text', text: 'The footer is fixed.' }] } },
  ];
  let history: ReturnType<typeof vi.fn>;
  let answer: (v: unknown) => void;
  beforeEach(() => {
    installServer();
    claudeCode.connect.mockResolvedValue({ success: true, events: newest, earlier: 2, claudeSessionId: 'cs-1' });
    history = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    (claudeCode as unknown as { history: typeof history }).history = history;
  });

  it('asks for the newest page, draws it with a loading row, then folds the earlier messages in above it', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText('The footer is fixed.')).toBeTruthy());
    expect(claudeCode.connect).toHaveBeenCalledWith('claude-1', { paged: true });
    expect(screen.getByText(/Loading earlier messages/)).toBeTruthy();
    expect(screen.queryByText('The header is fixed.')).toBeNull();
    expect(history).toHaveBeenCalledWith('claude-1', 2);

    await act(async () => { answer({ success: true, events: older, earlier: null }); });
    await waitFor(() => expect(screen.getByText('The header is fixed.')).toBeTruthy());
    expect(screen.queryByText(/Loading earlier messages/)).toBeNull();
    // Earlier history goes above: the conversation reads in order.
    const text = document.body.textContent ?? '';
    expect(text.indexOf('The header is fixed.')).toBeLessThan(text.indexOf('The footer is fixed.'));
  });

  it('still reads newest first when the first read failed — nothing was drawn to protect', async () => {
    claudeCode.connect.mockResolvedValueOnce({ success: false, error: 'Not connected' });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText(/Couldn't load this conversation/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    await waitFor(() => expect(screen.getByText('The footer is fixed.')).toBeTruthy());
    expect(claudeCode.connect).toHaveBeenLastCalledWith('claude-1', { paged: true });
  });

  it("marks every drawn message as a place the reader's position is kept by — Claude's replies included", async () => {
    const { container } = render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText('The footer is fixed.')).toBeTruthy());
    const rows = [...container.querySelectorAll('[data-message-row]')];
    expect(rows.some((row) => row.textContent?.includes('now the footer'))).toBe(true);
    expect(rows.some((row) => row.textContent?.includes('The footer is fixed.'))).toBe(true);
  });

  it('reads a conversation switched back to newest first again, after another was shown', async () => {
    const { rerender } = render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText('The footer is fixed.')).toBeTruthy());
    rerender(<ClaudeCodeViewport instanceId="claude-2" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenLastCalledWith('claude-2', { paged: true }));
    rerender(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenLastCalledWith('claude-1', { paged: true }));
  });

  it('says when the earlier messages could not be read, and reads them on Retry', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(history).toHaveBeenCalledTimes(1));
    await act(async () => { answer({ success: false, error: 'Not connected' }); });
    await waitFor(() => expect(screen.getByText(/Couldn't load earlier messages — Not connected/)).toBeTruthy());
    // What was read stays on screen.
    expect(screen.getByText('The footer is fixed.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
    expect(history).toHaveBeenLastCalledWith('claude-1', 2);
    await act(async () => { answer({ success: true, events: older, earlier: null }); });
    await waitFor(() => expect(screen.getByText('The header is fixed.')).toBeTruthy());
  });
});

/**
 * A conversation longer than its session holds says so (`trimmed`); the rest
 * is in the coder's transcript, and is read from there when the reader
 * reaches the top — not up front, and not as a notice that it is missing.
 */
describe('ClaudeCodeViewport — a trimmed conversation reads further back when the reader reaches the top', () => {
  const held: ClaudeStreamEvent[] = [
    { type: 'user', uuid: 'u2', runhqSeq: 0, message: { content: [{ type: 'text', text: 'now the footer' }] } },
    { type: 'assistant', uuid: 'a2', runhqSeq: 1, message: { id: 'm2', content: [{ type: 'text', text: 'The footer is fixed.' }] } },
    { type: 'runhq:history', trimmed: true, runhqSeq: 2 },
  ];
  const onFile: ClaudeStreamEvent[] = [
    { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'fix the header' }] } },
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'text', text: 'The header is fixed.' }] } },
  ];
  let archive: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    installServer();
    claudeCode.connect.mockResolvedValue({ success: true, events: held, earlier: null, claudeSessionId: 'cs-1' });
    archive = vi.fn().mockResolvedValue({ success: true, events: onFile, earlier: null });
    (claudeCode as unknown as { archive: typeof archive }).archive = archive;
  });

  it('reads the messages before the oldest one held once the top is reached, and stops saying any were trimmed', async () => {
    const { container } = render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    // Read far down a long conversation: nothing is fetched yet.
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 5000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 });
    scroller.scrollTop = 4600;
    await waitFor(() => expect(screen.getByText('The footer is fixed.')).toBeTruthy());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load earlier messages' })).toBeTruthy());
    expect(archive).not.toHaveBeenCalled();
    expect(screen.queryByText(/Earlier messages trimmed/)).toBeNull();

    // Scrolling up to the top reads what came before, anchored on the oldest held message.
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(screen.getByText('The header is fixed.')).toBeTruthy());
    expect(archive).toHaveBeenCalledWith('claude-1', { anchor: 'u2' });
    const text = document.body.textContent ?? '';
    expect(text.indexOf('The header is fixed.')).toBeLessThan(text.indexOf('The footer is fixed.'));
    // That was the start of it: nothing more to load, and nothing trimmed.
    expect(screen.queryByRole('button', { name: 'Load earlier messages' })).toBeNull();
    expect(screen.queryByText(/Earlier messages trimmed/)).toBeNull();
  });

  it('says the earlier messages were trimmed when there is no transcript to read them from', async () => {
    archive.mockResolvedValue({ success: false, unavailable: true, error: 'The earlier conversation is not on file' });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    // A conversation that does not fill the pane is at its top already.
    await waitFor(() => expect(archive).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText(/Earlier messages trimmed/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Load earlier messages' })).toBeNull();
  });

  it('says when the read failed, and reads it again on Retry', async () => {
    archive.mockResolvedValueOnce({ success: false, error: 'Not connected' });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText(/Couldn't load earlier messages — Not connected/)).toBeTruthy());
    expect(archive).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    await waitFor(() => expect(screen.getByText('The header is fixed.')).toBeTruthy());
    expect(archive).toHaveBeenLastCalledWith('claude-1', { anchor: 'u2' });
  });
});

/**
 * A reply that uses tools arrives as one assistant turn per API round trip.
 * It is one answer, so it is drawn as one message: one avatar, one column,
 * the tool lines of every round trip siblings in it — which is what lets a
 * run of them pack tight instead of sitting a message-gap apart.
 */
describe('ClaudeCodeViewport — a reply that used tools', () => {
  it('draws every round trip of one reply in one column, its tool lines side by side', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    await live({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'check the build' }] } });
    await live({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Looking at the build.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm build' } }] } });
    await live({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
    await live({ type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pnpm test' } }] } });
    await live({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } });
    await live({ type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'Build and tests pass.' }] } });

    const opening = screen.getByText('Looking at the build.');
    const closing = screen.getByText('Build and tests pass.');
    const lines = document.querySelectorAll('[data-tool-line]');
    expect(lines).toHaveLength(2);

    // One column holds the whole reply…
    const column = lines[0].parentElement!;
    expect(column.contains(opening)).toBe(true);
    expect(column.contains(closing)).toBe(true);
    expect(lines[1].parentElement).toBe(column);
    // …so the two round trips' tool lines are adjacent siblings, and the
    // second packs up against the first.
    expect(lines[0].nextElementSibling).toBe(lines[1]);
  });
});

/**
 * Scrolled up into the history, the way back to the newest output is one
 * click — the same arrow the Terminal view shows. jsdom has no layout, so the
 * scroller's geometry is set by hand.
 */
describe('ClaudeCodeViewport — jump to the bottom', () => {
  function geometry(el: HTMLElement, { scrollTop }: { scrollTop: number }) {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 400 });
    el.scrollTop = scrollTop;
    fireEvent.scroll(el);
  }

  it('offers the arrow only while scrolled up, and lands on the newest output', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'hello' }] } });
    await live({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hi there.' }] } });

    const scroller = screen.getByText('Hi there.').closest('.overflow-y-auto') as HTMLElement;
    geometry(scroller, { scrollTop: 1600 });
    expect(screen.queryByTitle('Scroll to bottom')).toBeNull();

    geometry(scroller, { scrollTop: 300 });
    fireEvent.click(screen.getByTitle('Scroll to bottom'));

    expect(scroller.scrollTop).toBe(2000);
    expect(screen.queryByTitle('Scroll to bottom')).toBeNull();
  });
});

/**
 * A reader at the newest output stays there however the conversation grows —
 * not only when a turn arrives. A Mermaid diagram draws itself after its
 * message is in, an approval card or a background shell's output joins below
 * the turns, and the composer growing a line shrinks the scroller: none of
 * these changes the turns, and each left the newest output (an approval's
 * Allow / Deny among it) below the fold. jsdom lays nothing out and has no
 * ResizeObserver, so both are stood in for.
 */
describe('ClaudeCodeViewport — the newest output stays in view as it grows', () => {
  const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
  class FakeResizeObserver {
    private readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: [] };
      observers.push(this.entry);
    }
    observe(target: Element) { this.entry.targets.push(target); }
    unobserve() {}
    disconnect() { this.entry.targets = []; }
  }
  /** The browser reporting that `el` changed size. */
  const resized = (el: Element) => act(() => {
    for (const o of observers) if (o.targets.includes(el)) o.callback([], o as unknown as ResizeObserver);
  });
  let height = 2000;
  function geometry(el: HTMLElement, scrollTop: number) {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 400 });
    el.scrollTop = scrollTop;
    fireEvent.scroll(el);
  }

  beforeEach(() => {
    observers.length = 0;
    height = 2000;
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function conversation() {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    await live({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'draw it' }] } });
    await live({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Here it is.' }] } });
    const scroller = screen.getByText('Here it is.').closest('.overflow-y-auto') as HTMLElement;
    return { scroller, content: scroller.firstElementChild as HTMLElement };
  }

  it('follows content that grows after it is drawn', async () => {
    const { scroller, content } = await conversation();
    geometry(scroller, 1600);
    // The diagram finishes drawing: 300px more, and no new turn.
    height = 2300;
    resized(content);
    expect(scroller.scrollTop).toBe(2300);
    expect(screen.queryByTitle('Scroll to bottom')).toBeNull();
  });

  it('keeps the newest output in view when the scroller itself shrinks', async () => {
    const { scroller } = await conversation();
    geometry(scroller, 1600);
    // The composer grew a line: the conversation's area got shorter.
    height = 2040;
    resized(scroller);
    expect(scroller.scrollTop).toBe(2040);
  });

  it('keeps the pin when output streams in between its own scroll and that scroll\'s event', async () => {
    const { scroller, content } = await conversation();
    geometry(scroller, 1600);
    // Pinned at 1600 of 2000; the next scroll event arrives after 100px more
    // streamed in, so it measures 60px short of the bottom — though nobody
    // scrolled up.
    height = 2100;
    geometry(scroller, 1640);
    expect(screen.queryByTitle('Scroll to bottom')).toBeNull();
    resized(content);
    expect(scroller.scrollTop).toBe(2100);
  });

  it('leaves a reader who scrolled up where they are', async () => {
    const { scroller, content } = await conversation();
    geometry(scroller, 1600);
    geometry(scroller, 300);
    height = 2300;
    resized(content);
    expect(scroller.scrollTop).toBe(300);
  });

  // The menu closes on any scroll (it is fixed-position, its button is not),
  // so following the reply while it is open shut it the moment the reply
  // grew: in a real browser, the ⋯ on the message above a reply being
  // written opened and closed again with the next line.
  it('holds still while a message\'s ⋯ menu is open, and catches up when it closes', async () => {
    claudeCode.connect.mockResolvedValue({ success: true, events: [], claudeSessionId: 'cs-1', cwd: '/proj', resumed: true, kind: 'process', capabilities: { branches: true, rewindCode: true, sideQuestions: true } });
    const { scroller, content } = await conversation();
    geometry(scroller, 1600);

    fireEvent.click(screen.getByTestId('claude-message-actions'));
    expect(screen.getByRole('menu')).toBeTruthy();
    // The reply grows, and a turn arrives: neither moves the conversation.
    height = 2300;
    resized(content);
    await live({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'More.' }] } });
    expect(scroller.scrollTop).toBe(1600);
    expect(screen.getByRole('menu')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(scroller.scrollTop).toBe(2300);
    height = 2400;
    resized(content);
    expect(scroller.scrollTop).toBe(2400);
  });
});
