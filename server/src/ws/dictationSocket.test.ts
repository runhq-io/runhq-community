import http from 'node:http';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { attachDictationSocket, type DictationAuthorization, type DictationSocketDeps } from './dictationSocket.js';
import type { DictationService } from '../services/dictation/DictationService.js';
import type { VoiceStreamHandlers } from '../services/dictation/claudeVoiceStream.js';
import { ScriptedAccessPolicy } from '../auth/accessPolicy.testing.js';
import { NetworkSessionRegistry } from '../auth/networkSessions.js';

/** A DictationService whose Claude stream the test plays. */
function fakeService() {
  const opened: Array<{ language: string; handlers: VoiceStreamHandlers; sent: Buffer[]; finalize: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
  const service = {
    openClaude: (options: { language: string }, handlers: VoiceStreamHandlers) => {
      const record = { language: options.language, handlers, sent: [] as Buffer[], finalize: vi.fn(async () => handlers.onClose()), close: vi.fn() };
      opened.push(record);
      return { send: (pcm: Buffer) => record.sent.push(pcm), finalize: record.finalize, close: record.close };
    },
  };
  return { service: service as unknown as DictationService, opened };
}

let server: http.Server | null = null;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

type Verdict = 'ok' | 'unauthenticated' | 'forbidden';
const asAuthorization = (v: Verdict): DictationAuthorization =>
  v === 'ok' ? { verdict: 'ok', credential: { userId: 'u1' } } : { verdict: v };

async function listen(
  authorize: (token: string | undefined) => Promise<Verdict>,
  heartbeatMs?: number,
  extra: Partial<DictationSocketDeps> = {},
) {
  const { service, opened } = fakeService();
  server = http.createServer();
  attachDictationSocket({
    httpServer: server,
    dictation: service,
    authorize: async (token) => asAuthorization(await authorize(token)),
    heartbeatMs,
    ...extra,
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, opened };
}

const refusal = (url: string) =>
  new Promise<number>((resolve) => {
    const ws = new WebSocket(url);
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('open', () => resolve(101));
  });

describe('/dictation/claude', () => {
  it('is refused at the upgrade without a valid token (401) or the right to the coders (403)', async () => {
    const { base, opened } = await listen(async (token) => (token === 'member' ? 'forbidden' : token === 'good' ? 'ok' : 'unauthenticated'));
    expect(await refusal(`${base}/dictation/claude`)).toBe(401);
    expect(await refusal(`${base}/dictation/claude?token=nope`)).toBe(401);
    expect(await refusal(`${base}/dictation/claude?token=member`)).toBe(403);
    expect(opened).toHaveLength(0);
  });

  it('relays audio up and transcripts down, and finishes on finalize', async () => {
    const { base, opened } = await listen(async () => 'ok');
    const ws = new WebSocket(`${base}/dictation/claude?token=good&language=de-DE`);
    const received: unknown[] = [];
    ws.on('message', (data) => received.push(JSON.parse(data.toString())));
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    await new Promise((resolve) => ws.on('open', resolve));
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const upstream = opened[0];
    expect(upstream.language).toBe('de-DE');

    ws.send(Buffer.from([1, 2, 3, 4]));
    await vi.waitFor(() => expect(upstream.sent).toEqual([Buffer.from([1, 2, 3, 4])]));
    upstream.handlers.onReady();
    upstream.handlers.onTranscript('Hallo', false);
    upstream.handlers.onTranscript('Hallo Welt.', true);
    ws.send(JSON.stringify({ type: 'finalize' }));
    expect(await closed).toBe(1000);
    expect(upstream.finalize).toHaveBeenCalledTimes(1);
    expect(received).toEqual([
      { type: 'ready' },
      { type: 'transcript', text: 'Hallo', final: false },
      { type: 'transcript', text: 'Hallo Welt.', final: true },
    ]);
  });

  it('a language that is not a language tag is not passed on', async () => {
    const { base, opened } = await listen(async () => 'ok');
    const ws = new WebSocket(`${base}/dictation/claude?token=good&language=${encodeURIComponent('en&use_conversation_engine=false')}`);
    await new Promise((resolve) => ws.on('open', resolve));
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0].language).toBe('en');
    ws.close();
  });

  it('the browser going away ends the upstream stream', async () => {
    const { base, opened } = await listen(async () => 'ok');
    const ws = new WebSocket(`${base}/dictation/claude?token=good`);
    await new Promise((resolve) => ws.on('open', resolve));
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    ws.close();
    await vi.waitFor(() => expect(opened[0].close).toHaveBeenCalled());
  });

  it('a client that resets while the upgrade is being authorised is no uncaught error', async () => {
    let decide!: (v: 'ok') => void;
    const { base } = await listen(() => new Promise((resolve) => { decide = resolve; }));
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    try {
      const port = Number(new URL(base).port);
      const sock = net.connect(port, '127.0.0.1');
      await new Promise((r) => sock.on('connect', r));
      // RFC 6455 §4.1: the key is a random 16-byte nonce, base64.
      const wsKey = randomBytes(16).toString('base64');
      sock.write(`GET /dictation/claude?token=good HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${wsKey}\r\n\r\n`);
      await vi.waitFor(() => expect(decide).toBeTypeOf('function'));
      sock.resetAndDestroy();
      await new Promise((r) => setTimeout(r, 50));
      decide('ok');
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off('uncaughtException', uncaught);
    }
  });

  it('a client that stops answering pings is dropped, and its stream to Claude with it', async () => {
    const { base, opened } = await listen(async () => 'ok', 40);
    const ws = new WebSocket(`${base}/dictation/claude?token=good`, { autoPong: false });
    await new Promise((resolve) => ws.on('open', resolve));
    await vi.waitFor(() => expect(opened[0]?.close).toHaveBeenCalled(), { timeout: 2_000 });
  });

  it('a client that answers keeps its stream', async () => {
    const { base, opened } = await listen(async () => 'ok', 40);
    const ws = new WebSocket(`${base}/dictation/claude?token=good`);
    await new Promise((resolve) => ws.on('open', resolve));
    await new Promise((r) => setTimeout(r, 200));
    expect(opened[0].close).not.toHaveBeenCalled();
    ws.close();
  });

  describe('network policy', () => {
    const refusalBody = { error: 'IP_NOT_ALLOWED' as const, ip: '203.0.113.9', workspaces: [{ id: 'ws_1', name: 'Acme' }] };

    it('a token the network policy refuses is answered 403 with the refusal at the upgrade', async () => {
      const { service, opened } = fakeService();
      server = http.createServer();
      attachDictationSocket({
        httpServer: server,
        dictation: service,
        authorize: async () => ({ verdict: 'network', refusal: refusalBody }),
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const body = await new Promise<{ status: number; body: string }>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/dictation/claude?token=t`);
        ws.on('unexpected-response', (_req, res) => {
          let text = '';
          res.on('data', (c) => { text += c; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
        });
      });
      expect(body.status).toBe(403);
      expect(JSON.parse(body.body)).toEqual(refusalBody);
      expect(opened).toHaveLength(0);
    });

    it('an open dictation socket the policy stops admitting is told why and closed with 4403', async () => {
      const policy = new ScriptedAccessPolicy();
      const networkSessions = new NetworkSessionRegistry(policy);
      networkSessions.start(1_000_000);
      try {
        const { base, opened } = await listen(async () => 'ok', undefined, { networkSessions });
        const ws = new WebSocket(`${base}/dictation/claude?token=good`);
        const received: Array<Record<string, unknown>> = [];
        ws.on('message', (data) => received.push(JSON.parse(data.toString())));
        const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
        await new Promise((resolve) => ws.on('open', resolve));
        expect(networkSessions.size).toBe(1);

        policy.restrictTo(['198.51.100.20']);

        expect(await closed).toBe(4403);
        expect(received.at(-1)).toMatchObject({ type: 'error', code: 'IP_NOT_ALLOWED', network: { error: 'IP_NOT_ALLOWED' } });
        await vi.waitFor(() => expect(opened[0].close).toHaveBeenCalled());
        expect(networkSessions.size).toBe(0);
      } finally {
        networkSessions.stop();
      }
    });
  });
});

describe('an edition\'s relay', () => {
  const PATH = '/relay/dictation';
  const open = (url: string) =>
    new Promise<{ status: number; ws: WebSocket }>((resolve) => {
      const ws = new WebSocket(url);
      ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode ?? 0, ws }));
      ws.on('open', () => resolve({ status: 101, ws }));
    });
  /** The next upgrade handler in line (ws/server.ts on the real server): whatever no socket took. */
  const nextInLine = () =>
    server!.on('upgrade', (_req, socket: net.Socket) => setImmediate(() => {
      if (!socket.destroyed && socket.bytesWritten === 0) socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    }));

  it('opens on the relay\'s own verdict, without a member token, and bridges the same frames', async () => {
    const authorize = vi.fn(async () => 'unauthenticated' as const);
    const verify = vi.fn(() => true);
    const { base, opened } = await listen(authorize, undefined, { relays: [{ path: PATH, verify }] });
    const { status, ws } = await open(`${base}${PATH}?language=ko-KR`);
    expect(status).toBe(101);
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ url: `${PATH}?language=ko-KR` }));
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0].language).toBe('ko-KR');
    expect(authorize).not.toHaveBeenCalled();
    const got = new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()))));
    opened[0].handlers.onTranscript('안녕하세요', true);
    expect(await got).toEqual({ type: 'transcript', text: '안녕하세요', final: true });
    ws.close();
  });

  it('is refused (401) when the relay does not accept the upgrade, and nothing is opened', async () => {
    const { base, opened } = await listen(async () => 'ok', undefined, { relays: [{ path: PATH, verify: () => false }] });
    expect((await open(`${base}${PATH}?language=en`)).status).toBe(401);
    expect(opened).toHaveLength(0);
  });

  it('is English when the relay names no language', async () => {
    const { base, opened } = await listen(async () => 'ok', undefined, { relays: [{ path: PATH, verify: () => true }] });
    const { ws } = await open(`${base}${PATH}`);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0].language).toBe('en');
    ws.close();
  });

  it('without one, the socket takes no path but its own (Community)', async () => {
    const { base, opened } = await listen(async () => 'ok');
    nextInLine();
    expect((await open(`${base}/internal/dictation/claude?language=en`)).status).toBe(404);
    expect((await open(`${base}${PATH}`)).status).toBe(404);
    expect(opened).toHaveLength(0);
  });

  it('cannot take a member socket\'s path', () => {
    expect(() => attachDictationSocket({
      httpServer: http.createServer(),
      dictation: fakeService().service,
      authorize: async () => ({ verdict: 'unauthenticated' }),
      relays: [{ path: '/dictation/claude', verify: () => true }],
    })).toThrow(/already a dictation socket/);
  });
});

describe('/dictation/cloud', () => {
  const stream = () => ({ send: vi.fn(), finalize: vi.fn(async () => undefined), close: vi.fn() });

  it('bridges to the engine on RunHQ\'s keys, for someone allowed', async () => {
    const opened = stream();
    const open = vi.fn((_engine: string, _options: unknown, handlers: VoiceStreamHandlers) => {
      queueMicrotask(() => handlers.onTranscript('hello', true));
      return opened;
    });
    const { base } = await listen(async () => 'ok', undefined, { cloud: { open } as never });
    const ws = new WebSocket(`${base}/dictation/cloud?engine=deepgram&language=en&token=t`);
    const message = await new Promise<string>((resolve) => ws.on('message', (raw) => resolve(raw.toString())));
    expect(JSON.parse(message)).toEqual({ type: 'transcript', text: 'hello', final: true });
    expect(open.mock.calls[0].slice(0, 2)).toEqual(['deepgram', { language: 'en' }]);
    ws.send(Buffer.from([1, 0]));
    await expect.poll(() => opened.send.mock.calls.length).toBe(1);
    ws.close();
  });

  it('refuses someone who may not spend the owner\'s credit, and an engine that is not RunHQ\'s', async () => {
    const open = vi.fn();
    const { base } = await listen(async () => 'forbidden', undefined, { cloud: { open } as never });
    expect(await refusal(`${base}/dictation/cloud?engine=deepgram&token=t`)).toBe(403);
    expect(await refusal(`${base}/dictation/cloud?engine=claude&token=t`)).toBe(404);
    expect(open).not.toHaveBeenCalled();
  });
});
