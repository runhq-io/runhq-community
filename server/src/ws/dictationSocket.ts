/**
 * `/dictation/claude` — the browser's microphone, relayed to Claude's
 * speech-to-text (see services/dictation/DictationService.ts).
 *
 * Its own socket, not a message type on `/ws`: the audio is a steady stream
 * of binary frames, and `/ws` parses every frame as JSON. Authenticated at
 * the upgrade with the same token `/ws` takes (`?token=`), and authorised
 * there (`authorize`: whoever may use the coders) — a socket that cannot is
 * never opened. The network policy (IP allowlist) judges the token at the
 * upgrade (403 + the refusal) and keeps judging the open socket: one it no
 * longer admits gets an `error` frame carrying the refusal, then close 4403.
 *
 * Browser → server   binary   16 kHz mono s16le PCM
 *                    text     {"type":"finalize"}  the person stopped: send
 *                                                  the last words, then close
 * `/dictation/cloud?engine=` — the same bridge onto an engine on RunHQ's keys,
 * through the BE (ee/services/dictation/CloudDictation.ts). Under the same rule:
 * it spends the workspace owner's credit, as the coders do.
 *
 * An edition's relays (`relays`) — the same bridge for a caller that is not a
 * member and has authorised its own speaker (cloud: the widget's, through
 * RunHQ's API). No member token: each relay judges its own upgrade (`verify`),
 * and `?language=` picks the language as on `/dictation/claude`.
 *
 * Server → browser   text     {"type":"ready"}
 *                             {"type":"transcript","text","final"}  `text` is
 *                               the whole utterance in flight; `final` once
 *                               settled (the next utterance starts afresh)
 *                             {"type":"error","message"}
 *                    close    1000 when the stream is over
 */
import { DICTATION_CLOUD_SOCKET_PATH, isDictationCloudEngine } from '@runhq/server-protocol';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { IP_NOT_ALLOWED, IP_NOT_ALLOWED_CLOSE_CODE, type IpNotAllowedBody } from '@runhq/server-protocol';
import { isPreviewSocketHost } from '../http/preview-host.js';
import { networkContextOf, type AuthNetworkContext } from '../auth/clientIp.js';
import { refuseUpgrade } from '../auth/gatedServer.js';
import { SIGNED_OUT_ERROR, type NetworkCredential } from '../auth/accessPolicy.js';
import type { NetworkSessionRegistry } from '../auth/networkSessions.js';
import type { VoiceStream, VoiceStreamHandlers } from '../services/dictation/claudeVoiceStream.js';
import type { HostedDictation } from '../services/dictation/hostedDictation.js';
import type { DictationService } from '../services/dictation/DictationService.js';
import { normalizeDictationLanguage } from '../services/dictation/DictationService.js';

export const DICTATION_SOCKET_PATH = '/dictation/claude';

/**
 * A way onto the Claude dictation bridge for a caller that is not a member: an
 * edition's (cloud: the widget's, ee/ws/widgetDictationRelay.ts). It answers
 * on its own path, and its upgrade is its own to judge — a refused one is a
 * 401, an accepted one is bridged exactly as `/dictation/claude` is.
 */
export interface DictationRelay {
  /** The upgrade path, e.g. `/internal/dictation/claude`. Never one of the member sockets'. */
  readonly path: string;
  /** Is this upgrade the relay's caller's? Judged before anything is opened. */
  verify(req: Pick<IncomingMessage, 'headers' | 'url'>): boolean;
}

/** One audio frame is ~100 ms (3.2 KB); anything far larger is not audio from our client. */
const MAX_FRAME_BYTES = 256 * 1024;
/** A client that has not answered a ping within this long is gone. */
const HEARTBEAT_MS = 15_000;

/** The upgrade's verdict: 401, 403, 403 + network refusal, or open (with what to re-judge it by). */
export type DictationAuthorization =
  | { verdict: 'ok'; credential: NetworkCredential }
  | { verdict: 'unauthenticated' }
  | { verdict: 'forbidden' }
  | { verdict: 'network'; refusal: IpNotAllowedBody };

export interface DictationSocketDeps {
  httpServer: Server;
  dictation: DictationService;
  /**
   * Is this token's holder signed in AND allowed the coders' engines, from
   * `network` (the address the upgrade arrived from)?
   */
  authorize: (token: string | undefined, network: AuthNetworkContext) => Promise<DictationAuthorization>;
  /** The session a browser's upgrade carries besides a `?token=` (Community: its session cookie); see ws/server.ts. */
  upgradeCredential?: (req: IncomingMessage) => string | undefined;
  /** The engines on RunHQ's keys. Absent ⇒ that socket is not offered. */
  cloud?: Pick<HostedDictation, 'open'>;
  /** Re-judges open sockets against the network policy. Absent ⇒ judged at the upgrade only. */
  networkSessions?: NetworkSessionRegistry;
  /** Upgrades for preview hosts belong to the preview proxy. */
  previewDomain?: string;
  /** How often a silent client is asked whether it is still there. */
  heartbeatMs?: number;
  /** The edition's relays (see {@link DictationRelay}); absent ⇒ only the member sockets exist. */
  relays?: readonly DictationRelay[];
}

function refuse(socket: Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export function bridgeDictationSocket(ws: WebSocket, dictation: DictationService, language: string, heartbeatMs = HEARTBEAT_MS): void {
  bridgeVoiceStream(ws, (handlers) => dictation.openClaude({ language }, handlers), heartbeatMs);
}

/** The microphone's socket ⇄ one speech-to-text stream, whichever service is behind it. */
function bridgeVoiceStream(ws: WebSocket, open: (handlers: VoiceStreamHandlers) => VoiceStream, heartbeatMs: number = HEARTBEAT_MS): void {
  // A browser that vanished without closing (a laptop asleep, a network
  // switch) never says so, and a silent person sends nothing: without a
  // heartbeat the stream to Claude — kept alive upstream — would outlive it.
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const heartbeat = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    ws.ping();
  }, heartbeatMs);

  const reply = (message: Record<string, unknown>) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };
  const stream = open({
    onReady: () => reply({ type: 'ready' }),
    onTranscript: (text, final) => reply({ type: 'transcript', text, final }),
    onError: (message) => reply({ type: 'error', message }),
    onClose: () => {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000);
    },
  });
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      stream.send(Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer));
      return;
    }
    let message: { type?: unknown };
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message.type === 'finalize') void stream.finalize();
  });
  ws.on('close', () => {
    clearInterval(heartbeat);
    stream.close();
  });
  ws.on('error', () => {
    clearInterval(heartbeat);
    stream.close();
  });
}

export function attachDictationSocket(deps: DictationSocketDeps): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const relays = new Map<string, DictationRelay>();
  for (const relay of deps.relays ?? []) {
    if (relay.path === DICTATION_SOCKET_PATH || relay.path === DICTATION_CLOUD_SOCKET_PATH || relays.has(relay.path)) {
      throw new Error(`A dictation relay cannot take ${relay.path}: it is already a dictation socket`);
    }
    relays.set(relay.path, relay);
  }

  deps.httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const host = req.headers.host || 'localhost';
    const url = new URL(req.url || '/', `http://${host}`);
    const onCloud = url.pathname === DICTATION_CLOUD_SOCKET_PATH;
    const relay = relays.get(url.pathname);
    if (url.pathname !== DICTATION_SOCKET_PATH && !relay && !onCloud) return;
    if (isPreviewSocketHost(host, deps.previewDomain)) return;

    if (relay) {
      if (!relay.verify(req)) return refuse(socket, '401 Unauthorized');
      const relayLanguage = normalizeDictationLanguage(url.searchParams.get('language')) ?? 'en';
      wss.handleUpgrade(req, socket, head, (ws) => bridgeDictationSocket(ws, deps.dictation, relayLanguage, deps.heartbeatMs));
      return;
    }

    const cloudEngine = url.searchParams.get('engine');
    const cloud = deps.cloud;
    if (onCloud && (!cloud || !isDictationCloudEngine(cloudEngine))) return refuse(socket, '404 Not Found');

    // Authorising is asynchronous, and Node's HTTP server stops listening for
    // a socket's errors once it hands it to 'upgrade': a client resetting
    // meanwhile would be an uncaught error. The socket's errors are owned here
    // until `ws` takes it over.
    const onSocketError = () => socket.destroy();
    socket.on('error', onSocketError);
    const network = networkContextOf(req);
    void deps
      .authorize(url.searchParams.get('token') || deps.upgradeCredential?.(req) || undefined, network)
      .then((result) => {
        socket.off('error', onSocketError);
        if (socket.destroyed) return;
        if (result.verdict === 'unauthenticated') return refuse(socket, '401 Unauthorized');
        if (result.verdict === 'forbidden') return refuse(socket, '403 Forbidden');
        if (result.verdict === 'network') return refuseUpgrade(socket, result.refusal);
        const language = normalizeDictationLanguage(url.searchParams.get('language')) ?? 'en';
        const { credential } = result;
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (deps.networkSessions) {
            const unregister = deps.networkSessions.register({
              network,
              credential: () => credential,
              refuse: (refusal) => {
                if (ws.readyState !== WebSocket.OPEN) return;
                ws.send(JSON.stringify({ type: 'error', message: 'Your IP address is not allowed', code: IP_NOT_ALLOWED, network: refusal }));
                ws.close(IP_NOT_ALLOWED_CLOSE_CODE, IP_NOT_ALLOWED);
              },
              signedOut: () => {
                if (ws.readyState !== WebSocket.OPEN) return;
                ws.send(JSON.stringify({ type: 'error', message: SIGNED_OUT_ERROR }));
                ws.close(1008, SIGNED_OUT_ERROR);
              },
            });
            ws.once('close', unregister);
          }
          if (onCloud && cloud && isDictationCloudEngine(cloudEngine)) {
            bridgeVoiceStream(ws, (handlers) => cloud.open(cloudEngine, { language }, handlers), deps.heartbeatMs);
          } else {
            bridgeDictationSocket(ws, deps.dictation, language, deps.heartbeatMs);
          }
        });
      })
      .catch((err: unknown) => {
        socket.off('error', onSocketError);
        if (socket.destroyed) return;
        console.warn(`[Dictation] upgrade failed: ${err instanceof Error ? err.message : err}`);
        refuse(socket, '500 Internal Server Error');
      });
  });
}
