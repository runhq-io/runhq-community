// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { DictationEngines } from '@runhq/server-protocol';
import type { DictationHandlers } from '../lib/dictation/types';
import { FakeRecognition, installFakeSpeechRecognition, uninstallFakeSpeechRecognition } from '../test/fakeSpeechRecognition';

/** Which coder engine was started, and its handlers — the engines themselves have their own tests. */
const started = vi.hoisted(() => [] as Array<{ engine: 'claude' | 'codex'; target: unknown; handlers: DictationHandlers; stop: () => void; abort: () => void }>);
vi.mock('../lib/dictation/claudeEngine', () => ({
  startClaudeDictation: (url: string, handlers: DictationHandlers) => {
    const s = { engine: 'claude' as const, target: url, handlers, stop: vi.fn(), abort: vi.fn() };
    started.push(s);
    return s;
  },
}));
vi.mock('../lib/dictation/codexEngine', () => ({
  startCodexDictation: (answer: unknown, handlers: DictationHandlers) => {
    const s = { engine: 'codex' as const, target: answer, handlers, stop: vi.fn(), abort: vi.fn() };
    started.push(s);
    return s;
  },
}));

import { useDictation } from './useDictation';
import { resetCoderEnginesForTests } from '../lib/dictation/engines';

const win = window as unknown as { server?: unknown };

function workspace(engines: DictationEngines) {
  win.server = {
    connection: { serverUrl: 'https://ws.example' },
    dictation: {
      engines: vi.fn(async () => engines),
      codexCall: vi.fn(),
      claudeSocketUrl: vi.fn((language: string) => `wss://ws.example/dictation/claude?language=${language}`),
      cloudSocketUrl: vi.fn((engine: string, language: string) => `wss://ws.example/dictation/cloud?engine=${engine}&language=${language}`),
    },
  };
}

beforeEach(() => {
  started.length = 0;
  resetCoderEnginesForTests();
  installFakeSpeechRecognition();
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn() } });
});
afterEach(() => {
  uninstallFakeSpeechRecognition();
  delete win.server;
});

async function mount(engine?: 'claude' | 'codex') {
  const onTranscript = vi.fn();
  const hook = renderHook(() => useDictation({ onTranscript, engine }));
  await waitFor(() => expect(hook.result.current.engine).not.toBe('browser'));
  return { ...hook, onTranscript };
}

describe('useDictation — the coders\' engines', () => {
  it('a Claude chat dictates with Claude\'s engine', async () => {
    workspace({ claude: true, codex: true });
    const { result } = await mount('claude');
    expect(result.current.engine).toBe('claude');
    act(() => result.current.start());
    expect(started.map((s) => s.engine)).toEqual(['claude']);
    expect(started[0].target).toMatch(/^wss:\/\/ws\.example\/dictation\/claude\?language=/);
    expect(FakeRecognition.instances).toHaveLength(0);
  });

  it('a Codex chat dictates with Codex\'s engine', async () => {
    workspace({ claude: true, codex: true });
    const { result } = await mount('codex');
    act(() => result.current.start());
    expect(started.map((s) => s.engine)).toEqual(['codex']);
  });

  it('falls back to the other coder, then to the browser', async () => {
    workspace({ claude: false, codex: true });
    const first = await mount('claude');
    expect(first.result.current.engine).toBe('codex');
    first.unmount();

    resetCoderEnginesForTests();
    workspace({ claude: false, codex: false });
    const { result } = renderHook(() => useDictation({ onTranscript: vi.fn(), engine: 'claude' }));
    await waitFor(() => expect((win.server as { dictation: { engines: ReturnType<typeof vi.fn> } }).dictation.engines).toHaveBeenCalled());
    act(() => result.current.start());
    expect(started).toHaveLength(0);
    expect(FakeRecognition.instances).toHaveLength(1);
  });

  it('is connecting until the engine hears, listening until it ends, and keeps its error', async () => {
    workspace({ claude: true, codex: false });
    const { result, onTranscript } = await mount('claude');
    act(() => result.current.start());
    expect(result.current).toMatchObject({ listening: true, connecting: true });
    const { handlers } = started[0];
    act(() => handlers.onListening());
    expect(result.current).toMatchObject({ listening: true, connecting: false });
    act(() => handlers.onTranscript({ final: 'hello', interim: 'there' }));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'hello', interim: 'there' });
    act(() => {
      handlers.onError('Claude is not signed in on this workspace.');
      handlers.onEnd();
    });
    expect(result.current).toMatchObject({ listening: false, connecting: false, error: 'Claude is not signed in on this workspace.' });
  });

  it('works where the browser has no recognizer of its own (Firefox)', async () => {
    uninstallFakeSpeechRecognition();
    workspace({ claude: true, codex: false });
    const { result } = await mount();
    expect(result.current.supported).toBe(true);
    expect(result.current.engine).toBe('claude');
  });

  it('an aborted session\'s late reports reach nothing', async () => {
    workspace({ claude: true, codex: false });
    const { result, onTranscript } = await mount('claude');
    act(() => result.current.start());
    act(() => result.current.abort());
    expect(started[0].abort).toHaveBeenCalled();
    act(() => started[0].handlers.onTranscript({ final: 'late', interim: '' }));
    expect(onTranscript).not.toHaveBeenCalled();
    expect(result.current.listening).toBe(false);
  });

  it('a press after the engine list has gone stale starts at once, inside the click, and refreshes it for next time', async () => {
    workspace({ claude: true, codex: false });
    const { result } = await mount('claude');
    const engines = (win.server as { dictation: { engines: ReturnType<typeof vi.fn> } }).dictation.engines;
    const calls = engines.mock.calls.length;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60_000);
    try {
      act(() => result.current.start());
      expect(started.map((s) => s.engine)).toEqual(['claude']);
      await waitFor(() => expect(engines.mock.calls.length).toBe(calls + 1));
    } finally {
      clock.mockRestore();
    }
  });
});

describe('useDictation — the person\'s chosen engine', () => {
  it('a chosen coder beats the chat\'s coder', async () => {
    workspace({ claude: true, codex: true, chosen: 'claude' });
    const { result } = await mount('codex');
    expect(result.current.engine).toBe('claude');
  });

  it('the browser can be chosen over signed-in coders', async () => {
    workspace({ claude: true, codex: true, chosen: 'browser' });
    const hook = renderHook(() => useDictation({ onTranscript: vi.fn() }));
    await waitFor(() => expect((win.server as { dictation: { engines: ReturnType<typeof vi.fn> } }).dictation.engines).toHaveBeenCalled());
    await waitFor(() => expect(hook.result.current.engine).toBe('browser'));
  });

  it('a chosen engine that cannot run here falls back to the usual order', async () => {
    workspace({ claude: true, codex: false, openai: false, chosen: 'openai' });
    const { result } = await mount();
    expect(result.current.engine).toBe('claude');
  });
});

