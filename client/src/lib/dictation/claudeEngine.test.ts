// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DictationHandlers } from './types';

/** The microphone, played by the test: `chunk()` is the worklet delivering audio. */
const mic = vi.hoisted(() => ({
  deliver: null as ((pcm: ArrayBuffer) => void) | null,
  open: null as { resolve: (c: unknown) => void; reject: (e: unknown) => void } | null,
  stop: vi.fn(async () => undefined),
  release: vi.fn(),
}));
vi.mock('./pcmCapture', () => ({
  openPcmCapture: (onChunk: (pcm: ArrayBuffer) => void) =>
    new Promise((resolve, reject) => {
      mic.deliver = onChunk;
      mic.open = { resolve, reject };
    }),
}));

import { startClaudeDictation } from './claudeEngine';

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static last: FakeSocket;
  readyState = FakeSocket.CONNECTING;
  binaryType = 'blob';
  sent: Array<string | ArrayBuffer> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.last = this;
  }
  send(data: string | ArrayBuffer) { this.sent.push(data); }
  close() {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code: 1005 });
  }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  message(message: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(message) }); }
  serverClose(code: number) { this.readyState = FakeSocket.CLOSED; this.onclose?.({ code }); }
}

const chunk = (n: number) => new Uint8Array([n]).buffer;
const flush = () => new Promise((r) => setTimeout(r, 0));

function handlers() {
  const events: string[] = [];
  const h: DictationHandlers = {
    onListening: () => events.push('listening'),
    onTranscript: (t) => events.push(`${t.final}|${t.interim}`),
    onError: (m) => events.push(`error:${m}`),
    onEnd: () => events.push('end'),
  };
  return { h, events };
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket);
  mic.stop.mockClear();
  mic.release.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

async function started() {
  const { h, events } = handlers();
  const session = startClaudeDictation('ws://host/dictation/claude?token=t', h);
  const socket = FakeSocket.last;
  mic.open!.resolve({ stop: mic.stop, release: mic.release });
  await flush();
  return { session, socket, events };
}

describe('startClaudeDictation', () => {
  it('is listening once the microphone is open, before the socket is — nothing said meanwhile is lost', async () => {
    const { socket, events } = await started();
    expect(socket.binaryType).toBe('arraybuffer');
    expect(events).toEqual(['listening']);
    mic.deliver!(chunk(1));
    mic.deliver!(chunk(2));
    expect(socket.sent).toEqual([]);
    socket.open();
    mic.deliver!(chunk(3));
    expect(socket.sent).toEqual([chunk(1), chunk(2), chunk(3)]);
  });

  it('settles each utterance on its final report and shows the next one as the tail', async () => {
    const { socket, events } = await started();
    socket.open();
    socket.message({ type: 'transcript', text: 'And so', final: false });
    socket.message({ type: 'transcript', text: 'And so my fellow Americans,', final: true });
    socket.message({ type: 'transcript', text: 'ask not', final: false });
    expect(events.slice(1)).toEqual(['|And so', 'And so my fellow Americans,|', 'And so my fellow Americans,|ask not']);
  });

  it('a stop flushes the microphone, then asks for the last words; the server closing ends it', async () => {
    const { session, socket, events } = await started();
    socket.open();
    session.stop();
    expect(mic.stop).toHaveBeenCalledTimes(1);
    await flush();
    expect(socket.sent.at(-1)).toBe('{"type":"finalize"}');
    socket.message({ type: 'transcript', text: 'for your country.', final: true });
    socket.serverClose(1000);
    expect(events).toEqual(['listening', 'for your country.|', 'end']);
  });

  it('a stop before the socket is up sends the held audio and then the finalize, in that order', async () => {
    const { session, socket } = await started();
    mic.deliver!(chunk(1));
    session.stop();
    await flush();
    socket.open();
    expect(socket.sent).toEqual([chunk(1), '{"type":"finalize"}']);
  });

  it('reports the server\'s reason when the session fails', async () => {
    const { socket, events } = await started();
    socket.open();
    socket.message({ type: 'error', message: 'Claude is not signed in on this workspace.' });
    socket.serverClose(1000);
    expect(events).toEqual(['listening', 'error:Claude is not signed in on this workspace.', 'end']);
  });

  it('a dropped connection mid-dictation is said as such', async () => {
    const { socket, events } = await started();
    socket.open();
    socket.serverClose(1006);
    expect(events).toEqual(['listening', 'error:Lost the connection to the workspace while dictating.', 'end']);
    expect(mic.release).toHaveBeenCalled();
  });

  it('a blocked microphone ends the session with the reason', async () => {
    const { h, events } = handlers();
    startClaudeDictation('ws://host/dictation/claude', h);
    mic.open!.reject(new DOMException('denied', 'NotAllowedError'));
    await flush();
    expect(events).toEqual(['error:Microphone access is blocked. Allow the microphone for this site to dictate.', 'end']);
    expect(FakeSocket.last.readyState).toBe(FakeSocket.CLOSED);
  });

  it('abort releases everything and reports nothing more', async () => {
    const { session, socket, events } = await started();
    socket.open();
    session.abort();
    socket.message({ type: 'transcript', text: 'late', final: true });
    expect(events).toEqual(['listening']);
    expect(mic.release).toHaveBeenCalled();
    expect(socket.readyState).toBe(FakeSocket.CLOSED);
  });
});
