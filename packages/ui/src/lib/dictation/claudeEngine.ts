import { transcriptOf, type DictationHandlers, type DictationSession } from './types';
import { workspaceAccess } from '../../api/workspaceAccess';

/**
 * Dictation on Claude's speech-to-text — the engine of Claude Code's voice
 * mode — through the workspace server, which holds the Claude sign-in
 * (`/dictation/claude`, see server/src/ws/dictationSocket.ts). Shared by the
 * web console (client/src/lib/dictation/claudeEngine.ts, which the cloud's
 * widget bundles too) and the RunHQ app
 * (apps/mobile/src/dictation); each brings its own microphone as
 * `openCapture`: 16 kHz mono 16-bit PCM in ~100 ms chunks.
 *
 * The person is heard from the moment the microphone opens: chunks captured
 * before the socket is up are queued here, and the server holds what arrives
 * before Claude's service has answered, so no first word is lost to the
 * connection.
 */

/** The microphone, delivering PCM until stopped. */
export interface PcmCapture {
  /** Stop listening; resolves once the last partial chunk has been delivered and the microphone released. */
  stop: () => Promise<void>;
  /** Release the microphone now, dropping anything not yet delivered. */
  release: () => void;
}

/** Open the microphone and start delivering PCM; rejects when it cannot be opened. */
export type OpenPcmCapture = (onChunk: (pcm: ArrayBuffer) => void) => Promise<PcmCapture>;

/** After a stop, how long the last words may take before the session ends without them. */
const FINALIZE_TIMEOUT_MS = 8_000;

/** The words this engine itself says (the server's errors arrive in its own). */
export interface ClaudeDictationCopy {
  microphoneError: (err: unknown) => string;
  connectionLost: string;
}

export function startClaudeDictation(
  socketUrl: string,
  handlers: DictationHandlers,
  openCapture: OpenPcmCapture,
  copy: ClaudeDictationCopy,
): DictationSession {
  // The socket carries what the host's gate requires too (workspaceAccess.ts).
  const socket = new WebSocket(workspaceAccess().authorize(socketUrl));
  socket.binaryType = 'arraybuffer';
  const queued: ArrayBuffer[] = [];
  const settled: string[] = [];
  let tail = '';
  let capture: PcmCapture | null = null;
  let stopping = false;
  /** The capture has handed over its last chunk (or never opened). */
  let captureDone = false;
  let finalizeSent = false;
  let ended = false;
  let failure: string | null = null;
  let finalizeTimer: ReturnType<typeof setTimeout> | null = null;

  const end = () => {
    if (ended) return;
    ended = true;
    if (finalizeTimer) clearTimeout(finalizeTimer);
    capture?.release();
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
    if (failure) handlers.onError(failure);
    handlers.onEnd();
  };
  const fail = (message: string) => {
    failure ??= message;
    end();
  };
  // The last words are asked for once the socket is up and every chunk is on it.
  const maybeFinalize = () => {
    if (!stopping || !captureDone || finalizeSent || socket.readyState !== WebSocket.OPEN) return;
    finalizeSent = true;
    socket.send(JSON.stringify({ type: 'finalize' }));
  };

  socket.onopen = () => {
    if (ended) return;
    for (const chunk of queued.splice(0)) socket.send(chunk);
    maybeFinalize();
  };
  socket.onmessage = (event: MessageEvent) => {
    if (ended || typeof event.data !== 'string') return;
    let message: { type?: string; text?: string; final?: boolean; message?: string };
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === 'transcript' && typeof message.text === 'string') {
      // Each report is the utterance in flight, whole; a final one settles it.
      if (message.final) {
        settled.push(message.text);
        tail = '';
      } else {
        tail = message.text;
      }
      handlers.onTranscript(transcriptOf(settled, [tail]));
    } else if (message.type === 'error' && message.message) {
      failure ??= message.message;
    }
  };
  socket.onclose = (event: CloseEvent) => {
    if (ended) return;
    if (!stopping && event.code !== 1000) failure ??= copy.connectionLost;
    end();
  };

  openCapture((chunk) => {
    if (ended || finalizeSent) return;
    if (socket.readyState === WebSocket.OPEN) socket.send(chunk);
    else queued.push(chunk);
  }).then(
    (opened) => {
      if (ended || stopping) {
        opened.release();
        return;
      }
      capture = opened;
      handlers.onListening();
    },
    (err: unknown) => {
      if (!ended) fail(copy.microphoneError(err));
    },
  );

  return {
    stop: () => {
      if (ended || stopping) return;
      stopping = true;
      finalizeTimer = setTimeout(end, FINALIZE_TIMEOUT_MS);
      const flushed = capture ? capture.stop() : Promise.resolve();
      void flushed.then(() => {
        captureDone = true;
        if (!ended) maybeFinalize();
      });
    },
    abort: () => {
      if (ended) return;
      ended = true;
      if (finalizeTimer) clearTimeout(finalizeTimer);
      capture?.release();
      socket.close();
    },
  };
}
