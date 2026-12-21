import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { openVoiceStream, refusalMessage, voiceStreamUrl, type VoiceStreamHandlers } from './claudeVoiceStream.js';

/** Stands in for `ws`: records what was sent; the test plays the service. */
class FakeSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static last: FakeSocket;
  readyState = FakeSocket.CONNECTING;
  sent: Array<string | Buffer> = [];
  constructor(public url: string, public options: { headers: Record<string, string> }) {
    super();
    FakeSocket.last = this;
  }
  send(data: string | Buffer) { this.sent.push(data); }
  close(code = 1000) { this.finish(code); }
  terminate() { this.finish(1006); }
  open() { this.readyState = FakeSocket.OPEN; this.emit('open'); }
  frame(message: Record<string, unknown>) { this.emit('message', Buffer.from(JSON.stringify(message))); }
  finish(code: number, reason = '') {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.emit('close', code, Buffer.from(reason));
  }
}

function harness(extra: { via?: 'anthropic' | 'runhq'; connectTimeoutMs?: number } = {}) {
  const events: string[] = [];
  const handlers: VoiceStreamHandlers = {
    onReady: () => events.push('ready'),
    onTranscript: (text, final) => events.push(`${final ? 'final' : 'interim'}:${text}`),
    onError: (message, detail) => events.push(`error:${detail?.status ?? ''}:${message}`),
    onClose: () => events.push('close'),
  };
  const stream = openVoiceStream({ accessToken: 'tok', language: 'en', WebSocketImpl: FakeSocket as unknown as typeof WebSocket, ...extra }, handlers);
  return { stream, events, socket: FakeSocket.last };
}

describe('voiceStreamUrl', () => {
  it('asks for the format and engine the Claude CLI asks for', () => {
    const url = new URL(voiceStreamUrl('https://api.anthropic.com', 'de'));
    expect(`${url.protocol}//${url.host}${url.pathname}`).toBe('wss://api.anthropic.com/api/ws/speech_to_text/voice_stream');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      endpointing_ms: '300',
      utterance_end_ms: '1000',
      language: 'de',
      use_conversation_engine: 'true',
    });
  });
});

describe('openVoiceStream', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('authorises with the sign-in token and keeps the stream alive', () => {
    const { socket, events } = harness();
    expect(socket.options.headers.Authorization).toBe('Bearer tok');
    socket.open();
    expect(events).toEqual(['ready']);
    expect(socket.sent).toEqual(['{"type":"KeepAlive"}']);
    vi.advanceTimersByTime(8_000);
    expect(socket.sent).toEqual(['{"type":"KeepAlive"}', '{"type":"KeepAlive"}']);
  });

  it('relays audio as binary frames', () => {
    const { socket, stream } = harness();
    stream.send(Buffer.from([1, 2])); // not open yet: dropped, the caller holds audio until ready
    socket.open();
    stream.send(Buffer.from([3, 4]));
    expect(socket.sent.slice(1)).toEqual([Buffer.from([3, 4])]);
  });

  it('reports each utterance whole, and settles it on its endpoint', () => {
    const { socket, events } = harness();
    socket.open();
    socket.frame({ type: 'TranscriptText', data: 'And' });
    socket.frame({ type: 'TranscriptText', data: 'And so my' });
    socket.frame({ type: 'TranscriptEndpoint' });
    socket.frame({ type: 'TranscriptInterim', data: 'fellow' });
    expect(events).toEqual(['ready', 'interim:And', 'interim:And so my', 'final:And so my', 'interim:fellow']);
  });

  it('finalize sends CloseStream and resolves on the last endpoint, keeping the last words', async () => {
    const { socket, events, stream } = harness();
    socket.open();
    socket.frame({ type: 'TranscriptText', data: 'ask not' });
    const done = stream.finalize();
    expect(socket.sent.at(-1)).toBe('{"type":"CloseStream"}');
    stream.send(Buffer.from([9])); // after CloseStream: dropped
    expect(socket.sent.at(-1)).toBe('{"type":"CloseStream"}');
    socket.frame({ type: 'TranscriptText', data: 'ask not what' });
    socket.frame({ type: 'TranscriptEndpoint' });
    await done;
    expect(events).toEqual(['ready', 'interim:ask not', 'interim:ask not what', 'final:ask not what', 'close']);
  });

  it('a service that goes quiet after CloseStream still ends, its unsettled words kept', async () => {
    const { socket, events, stream } = harness();
    socket.open();
    socket.frame({ type: 'TranscriptText', data: 'half a thought' });
    const done = stream.finalize();
    vi.advanceTimersByTime(1_500);
    await done;
    expect(events).toEqual(['ready', 'interim:half a thought', 'final:half a thought', 'close']);
  });

  it('a refused upgrade is one error carrying its status, then the close', () => {
    const { socket, events } = harness();
    socket.emit('unexpected-response', {}, { statusCode: 401, resume: () => undefined });
    expect(events).toEqual(["error:401:Claude's speech service refused the connection (HTTP 401)", 'close']);
  });

  it('says why the service closed the stream (an unsupported language)', () => {
    const { socket, events } = harness();
    socket.open();
    socket.finish(1003, 'harmonic provider does not support the requested language');
    expect(events).toEqual(['ready', "error::Claude's speech service closed the stream: harmonic provider does not support the requested language (code 1003)", 'close']);
  });

  it('a socket that does not open in time ends, saying who did not answer — before a load balancer would', () => {
    const { events } = harness({ via: 'runhq' });
    vi.advanceTimersByTime(9_999);
    expect(events).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(events).toEqual(["error::RunHQ's speech relay did not answer within 10 s. Try again in a moment.", 'close']);
  });

  it('an open socket is not timed out', () => {
    const { socket, events } = harness({ connectTimeoutMs: 100 });
    socket.open();
    vi.advanceTimersByTime(60_000);
    expect(events).toEqual(['ready']);
  });

  it('a 504 from RunHQ’s relay is RunHQ’s API being unavailable, not Claude refusing', () => {
    const { socket, events } = harness({ via: 'runhq' });
    socket.emit('unexpected-response', {}, { statusCode: 504, resume: () => undefined });
    expect(events).toEqual(["error:504:RunHQ's API is unavailable (HTTP 504). Try again in a moment.", 'close']);
  });

  it('the relay closing the stream passes its reason, under its own name', () => {
    const { socket, events } = harness({ via: 'runhq' });
    socket.open();
    socket.finish(1011, "Claude's speech service did not answer in time");
    expect(events).toEqual(['ready', "error::RunHQ's speech relay closed the stream: Claude's speech service did not answer in time (code 1011)", 'close']);
  });

  it('names the service that could not be reached', () => {
    const { socket, events } = harness({ via: 'runhq' });
    socket.emit('error', new Error('getaddrinfo ENOTFOUND gateway.example.com'));
    socket.finish(1006);
    expect(events).toEqual(["error::RunHQ's speech relay could not be reached: getaddrinfo ENOTFOUND gateway.example.com", 'close']);
  });

  it('close() ends it at once and reports nothing more', () => {
    const { socket, events, stream } = harness();
    socket.open();
    socket.frame({ type: 'TranscriptText', data: 'never mind' });
    stream.close();
    expect(events).toEqual(['ready', 'interim:never mind', 'close']);
  });
});

describe('refusalMessage', () => {
  it('a 5xx from Claude directly is Claude’s service being unavailable', () => {
    expect(refusalMessage('anthropic', 503)).toBe("Claude's speech service is unavailable (HTTP 503). Try again in a moment.");
  });

  it('RunHQ’s relay refusing for funding says so', () => {
    expect(refusalMessage('runhq', 402)).toBe('Dictation on the RunHQ pool needs a RunHQ plan or credit (HTTP 402).');
  });
});
