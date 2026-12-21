/**
 * Claude's own speech-to-text — the engine behind Claude Code's voice mode —
 * spoken to the way the CLI speaks to it.
 *
 * The CLI streams the microphone to `wss://api.anthropic.com/api/ws/
 * speech_to_text/voice_stream`, authorised by the claude.ai sign-in it keeps
 * in `~/.claude/.credentials.json`: raw 16 kHz mono 16-bit PCM as binary
 * frames, a `KeepAlive` text frame every few seconds, and `CloseStream` when
 * the person stops. The service answers with JSON frames:
 *
 *   TranscriptText / TranscriptInterim   the utterance in flight, WHOLE (each
 *                                        one replaces the last, never appends)
 *   TranscriptEndpoint                   that utterance is settled
 *   TranscriptError / error              something went wrong
 *
 * This module is that client and nothing else: no credentials (the caller
 * hands it a token), no browser. The protocol facts — the query, the frame
 * names, the keep-alive cadence, the finalize timeouts — are the CLI's own
 * (Claude Code 2.1.x), so a transcript here is the one `/voice` would give.
 */
import WebSocket from 'ws';

export const VOICE_STREAM_PATH = '/api/ws/speech_to_text/voice_stream';
/** The audio the endpoint is told to expect — and so what callers must send. */
export const VOICE_STREAM_SAMPLE_RATE = 16_000;

const KEEP_ALIVE = '{"type":"KeepAlive"}';
const CLOSE_STREAM = '{"type":"CloseStream"}';
const KEEP_ALIVE_MS = 8_000;
/**
 * After `CloseStream`: the service sends the last utterance's endpoint and
 * closes. If it goes quiet instead, give up on more words after `noData`
 * without any, and on the stream after `safety` regardless.
 */
const FINALIZE_TIMEOUTS = { safety: 5_000, noData: 1_500 };
/**
 * The socket is open within this, or the stream ends saying who did not
 * answer — before a load balancer's own timeout, and while the person is
 * still holding the button. RunHQ's relay answers its upgrade within 5 s
 * (be: voiceRelay.ts ADMIT_DEADLINE_MS), so this outlasts it.
 */
export const CONNECT_TIMEOUT_MS = 10_000;

/** Who is at the other end of the socket: Claude's engine itself, or RunHQ's relay to it (the RunHQ pool). */
export type VoiceStreamVia = 'anthropic' | 'runhq';

const SERVICE_NAME: Record<VoiceStreamVia, string> = {
  anthropic: "Claude's speech service",
  runhq: "RunHQ's speech relay",
};

/** The words for an upgrade refused with `status`, naming the side that refused it. */
export function refusalMessage(via: VoiceStreamVia, status: number): string {
  if (via === 'runhq') {
    // The relay's 503, or the load balancer in front of the API (502/504): RunHQ's API, not Claude.
    if (status === 502 || status === 503 || status === 504) return `RunHQ's API is unavailable (HTTP ${status}). Try again in a moment.`;
    if (status === 402) return 'Dictation on the RunHQ pool needs a RunHQ plan or credit (HTTP 402).';
  } else if (status >= 500) {
    return `Claude's speech service is unavailable (HTTP ${status}). Try again in a moment.`;
  }
  return `${SERVICE_NAME[via]} refused the connection (HTTP ${status})`;
}

export interface VoiceStreamHandlers {
  /** The socket is open; audio sent from now on is heard. */
  onReady: () => void;
  /** `text` is the whole utterance so far; `final` once the service has settled it. */
  onTranscript: (text: string, final: boolean) => void;
  /** `status` is the HTTP status when the upgrade itself was refused (401: the token). */
  onError: (message: string, detail?: { status?: number }) => void;
  /** The stream is over, however it ended. Called once. */
  onClose: () => void;
}

export interface VoiceStream {
  /** One chunk of 16 kHz mono s16le PCM. Dropped once the stream is closing. */
  send: (pcm: Buffer) => void;
  /** Ask for the last words and wait for them (bounded); the stream then closes. */
  finalize: () => Promise<void>;
  /** End it now; words in flight are not waited for. */
  close: () => void;
}

export interface VoiceStreamOptions {
  accessToken: string;
  /** BCP 47 language the person speaks, e.g. `en`. */
  language: string;
  /** `https://api.anthropic.com`; the socket is the same origin over wss. */
  baseUrl?: string;
  /** Sent as the User-Agent, as the CLI sends its own. */
  userAgent?: string;
  /** Whose socket `baseUrl` is, for the words of an error. Default: Claude's. */
  via?: VoiceStreamVia;
  /** Default {@link CONNECT_TIMEOUT_MS}. */
  connectTimeoutMs?: number;
  /** Test seam: the WebSocket constructor. */
  WebSocketImpl?: typeof WebSocket;
}

export function voiceStreamUrl(baseUrl: string, language: string): string {
  const query = new URLSearchParams({
    encoding: 'linear16',
    sample_rate: String(VOICE_STREAM_SAMPLE_RATE),
    channels: '1',
    endpointing_ms: '300',
    utterance_end_ms: '1000',
    language,
    use_conversation_engine: 'true',
  });
  return `${baseUrl.replace(/^http/, 'ws')}${VOICE_STREAM_PATH}?${query.toString()}`;
}

export function openVoiceStream(options: VoiceStreamOptions, handlers: VoiceStreamHandlers): VoiceStream {
  const Impl = options.WebSocketImpl ?? WebSocket;
  const socket = new Impl(voiceStreamUrl(options.baseUrl ?? 'https://api.anthropic.com', options.language), {
    headers: {
      Authorization: `Bearer ${options.accessToken}`,
      'User-Agent': options.userAgent ?? 'runhq-dictation',
      'x-app': 'cli',
    },
  });

  const via = options.via ?? 'anthropic';
  const service = SERVICE_NAME[via];
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  let keepAlive: ReturnType<typeof setInterval> | null = null;
  let opened = false;
  /** `CloseStream` sent (or the stream closed): audio is no longer accepted. */
  let closing = false;
  /** `finalize()` was asked for: errors after it are the stream ending, not news. */
  let finalizing = false;
  let closed = false;
  /** An error was already reported; the close that follows it is not another. */
  let failed = false;
  /** The utterance in flight, not yet settled by an endpoint. */
  let pending = '';
  let settleFinalize: (() => void) | null = null;
  let onDataWhileFinalizing: (() => void) | null = null;

  // Words the service showed but never settled still happened: when the
  // stream ends without their endpoint they are reported as final, as the
  // CLI reports them.
  const promotePending = () => {
    if (!pending) return;
    const text = pending;
    pending = '';
    handlers.onTranscript(text, true);
  };

  const stopKeepAlive = () => {
    if (keepAlive) clearInterval(keepAlive);
    keepAlive = null;
  };

  let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    connectTimer = null;
    if (socket.readyState !== Impl.CONNECTING) return;
    failed = true;
    if (!finalizing) handlers.onError(`${service} did not answer within ${Math.round(connectTimeoutMs / 1000)} s. Try again in a moment.`);
    socket.terminate();
  }, connectTimeoutMs);
  const stopConnectTimer = () => {
    if (connectTimer) clearTimeout(connectTimer);
    connectTimer = null;
  };

  socket.on('open', () => {
    opened = true;
    stopConnectTimer();
    socket.send(KEEP_ALIVE);
    keepAlive = setInterval(() => {
      if (socket.readyState === Impl.OPEN) socket.send(KEEP_ALIVE);
    }, KEEP_ALIVE_MS);
    handlers.onReady();
  });

  socket.on('message', (raw: WebSocket.RawData) => {
    let frame: { type?: string; data?: string; description?: string; error_code?: string; message?: string };
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      return;
    }
    switch (frame.type) {
      case 'TranscriptText':
      case 'TranscriptInterim':
        if (closing) onDataWhileFinalizing?.();
        if (frame.data) {
          pending = frame.data;
          handlers.onTranscript(frame.data, false);
        }
        break;
      case 'TranscriptEndpoint': {
        const text = pending;
        pending = '';
        if (text) handlers.onTranscript(text, true);
        if (closing) settleFinalize?.();
        break;
      }
      case 'TranscriptError':
        promotePending();
        if (!finalizing) handlers.onError(frame.description ?? frame.error_code ?? 'Transcription failed');
        break;
      case 'error':
        promotePending();
        if (!finalizing) handlers.onError(frame.message ?? 'The speech service reported an error');
        break;
      default:
        break;
    }
  });

  socket.on('unexpected-response', (_req, res) => {
    const status = res.statusCode ?? 0;
    res.resume();
    failed = true;
    stopConnectTimer();
    if (!finalizing) handlers.onError(refusalMessage(via, status), { status });
    socket.terminate();
  });

  socket.on('error', (err: Error) => {
    promotePending();
    if (!finalizing && !closed && !failed) handlers.onError(opened ? `${service} connection failed: ${err.message}` : `${service} could not be reached: ${err.message}`);
    failed = true;
  });

  socket.on('close', (code: number, reason: Buffer) => {
    stopConnectTimer();
    stopKeepAlive();
    promotePending();
    settleFinalize?.();
    const wasClosing = closing;
    closing = true;
    if (!wasClosing && !finalizing && !closed && !failed && code !== 1000 && code !== 1005) {
      const why = reason.toString();
      handlers.onError(why ? `${service} closed the stream: ${why} (code ${code})` : `${service} closed the stream (code ${code})`);
    }
    if (!closed) {
      closed = true;
      handlers.onClose();
    }
  });

  return {
    send(pcm) {
      if (closing || socket.readyState !== Impl.OPEN) return;
      socket.send(pcm);
    },
    finalize() {
      if (finalizing || closing) return Promise.resolve();
      finalizing = true;
      return new Promise<void>((resolve) => {
        const safety = setTimeout(() => settleFinalize?.(), FINALIZE_TIMEOUTS.safety);
        const noData = setTimeout(() => settleFinalize?.(), FINALIZE_TIMEOUTS.noData);
        onDataWhileFinalizing = () => clearTimeout(noData);
        settleFinalize = () => {
          settleFinalize = null;
          onDataWhileFinalizing = null;
          clearTimeout(safety);
          clearTimeout(noData);
          promotePending();
          stopKeepAlive();
          if (socket.readyState === Impl.OPEN || socket.readyState === Impl.CONNECTING) socket.close(1000);
          resolve();
        };
        if (socket.readyState !== Impl.OPEN) {
          settleFinalize();
          return;
        }
        closing = true;
        socket.send(CLOSE_STREAM);
      });
    },
    close() {
      closing = true;
      finalizing = true;
      pending = '';
      stopConnectTimer();
      stopKeepAlive();
      settleFinalize?.();
      if (socket.readyState === Impl.OPEN || socket.readyState === Impl.CONNECTING) socket.terminate();
    },
  };
}
