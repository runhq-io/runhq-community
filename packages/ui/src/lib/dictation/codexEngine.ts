import { transcriptOf, type DictationHandlers, type DictationSession } from './types';

/**
 * Dictation on Codex's speech engine — OpenAI's realtime transcription, on
 * the workspace's ChatGPT sign-in — over WebRTC, the way Codex opens its own
 * voice sessions. Shared by the web console (client/src/lib/dictation,
 * the browser's WebRTC) and the RunHQ app (apps/mobile/src/dictation,
 * react-native-webrtc): each brings its microphone and peer connection as
 * `platform`; both speak the W3C API, so the session logic is one.
 *
 * The client makes the offer; the workspace server answers it (it holds the
 * sign-in, see server/src/services/dictation/DictationService.ts); from then
 * on the audio and the events go client ⇄ OpenAI directly. The session's
 * voice-activity detection cuts the speech into items, each transcribed as it
 * goes (`…transcription.delta`) and then settled (`…transcription.completed`).
 *
 * Audio sent before the connection is up is not heard, so the session only
 * reports listening once its event channel is open.
 */

/** The parts of a microphone MediaStream this engine uses. */
export interface CodexMicrophoneStream {
  getTracks(): Array<{ stop(): void }>;
  getAudioTracks(): Array<{ enabled: boolean }>;
}

interface CodexDataChannel {
  readonly readyState: string;
  onopen: ((event: any) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: any) => void) | null;
  send(data: string): void;
  close(): void;
}

/** The parts of an RTCPeerConnection this engine uses. */
export interface CodexPeerConnection {
  readonly connectionState: string;
  onconnectionstatechange: ((event: any) => void) | null;
  addTrack(track: any, stream: any): unknown;
  createDataChannel(label: string): CodexDataChannel;
  createOffer(): Promise<{ sdp?: string | null }>;
  setLocalDescription(description: any): Promise<void>;
  setRemoteDescription(description: { type: 'answer'; sdp: string }): Promise<void>;
  close(): void;
}

export interface CodexDictationPlatform {
  /** Open the microphone; rejects with the platform's own error when it can't. */
  getMicrophone: () => Promise<CodexMicrophoneStream>;
  createPeer: () => CodexPeerConnection;
}

/** The words this engine itself says (OpenAI's errors arrive in their own). */
export interface CodexDictationCopy {
  microphoneError: (err: unknown) => string;
  sessionClosed: string;
  connectFailed: string;
  couldNotStart: (detail: string | null) => string;
  failed: string;
}

/** After a stop, how long the last words may take before the session ends without them. */
const FINALIZE_TIMEOUT_MS = 6_000;

type RealtimeEvent = {
  type?: string;
  item_id?: string;
  previous_item_id?: string | null;
  item?: { id?: string };
  delta?: string;
  transcript?: string;
  error?: { message?: string; code?: string };
};

export function startCodexDictation(
  answerOffer: (sdp: string) => Promise<{ success: boolean; sdp?: string; error?: string }>,
  handlers: DictationHandlers,
  platform: CodexDictationPlatform,
  copy: CodexDictationCopy,
): DictationSession {
  /** Speech items in spoken order, each with its text so far and whether it is settled. */
  const order: string[] = [];
  const text = new Map<string, string>();
  const done = new Set<string>();
  let stream: CodexMicrophoneStream | null = null;
  let peer: CodexPeerConnection | null = null;
  let channel: CodexDataChannel | null = null;
  let stopping = false;
  /** A commit was asked for on stop and has not been answered (committed, or refused as empty). */
  let commitPending = false;
  let ended = false;
  let failure: string | null = null;
  let finalizeTimer: ReturnType<typeof setTimeout> | null = null;

  const release = () => {
    if (finalizeTimer) clearTimeout(finalizeTimer);
    stream?.getTracks().forEach((t) => t.stop());
    channel?.close();
    peer?.close();
  };
  const end = () => {
    if (ended) return;
    ended = true;
    release();
    if (failure) handlers.onError(failure);
    handlers.onEnd();
  };
  const fail = (message: string) => {
    failure ??= message;
    end();
  };

  const place = (itemId: string | undefined, previous?: string | null) => {
    if (!itemId || text.has(itemId)) return;
    text.set(itemId, '');
    const after = previous ? order.indexOf(previous) : -1;
    if (after >= 0) order.splice(after + 1, 0, itemId);
    else order.push(itemId);
  };
  const report = () => {
    // Settled is the run of finished items from the start; anything after
    // the first unfinished one is still the tail, finished or not.
    const firstOpen = order.findIndex((id) => !done.has(id));
    const split = firstOpen < 0 ? order.length : firstOpen;
    handlers.onTranscript(transcriptOf(order.slice(0, split).map((id) => text.get(id) ?? ''), order.slice(split).map((id) => text.get(id) ?? '')));
  };
  const maybeFinish = () => {
    if (stopping && !commitPending && order.every((id) => done.has(id))) end();
  };

  const onEvent = (event: RealtimeEvent) => {
    switch (event.type) {
      case 'input_audio_buffer.speech_started':
        place(event.item_id);
        break;
      case 'input_audio_buffer.committed':
        place(event.item_id, event.previous_item_id);
        commitPending = false;
        break;
      case 'conversation.item.added':
      case 'conversation.item.created':
        place(event.item?.id, event.previous_item_id);
        break;
      case 'conversation.item.input_audio_transcription.delta':
        if (!event.item_id || done.has(event.item_id)) break;
        place(event.item_id);
        text.set(event.item_id, (text.get(event.item_id) ?? '') + (event.delta ?? ''));
        report();
        break;
      case 'conversation.item.input_audio_transcription.completed':
        if (!event.item_id) break;
        place(event.item_id);
        text.set(event.item_id, event.transcript ?? text.get(event.item_id) ?? '');
        done.add(event.item_id);
        report();
        break;
      case 'conversation.item.input_audio_transcription.failed':
        if (!event.item_id) break;
        done.add(event.item_id);
        break;
      case 'error':
        // The commit sent on stop is refused when nothing was said since the
        // last item — that is the stop's answer, not a failure.
        if (stopping) commitPending = false;
        else failure ??= event.error?.message ?? copy.failed;
        break;
      default:
        break;
    }
    maybeFinish();
  };

  void (async () => {
    let granted: CodexMicrophoneStream;
    try {
      granted = await platform.getMicrophone();
    } catch (err) {
      if (!ended) fail(copy.microphoneError(err));
      return;
    }
    // Stopped or aborted while the browser was still asking: the session has
    // already been released (with no stream to release), so this microphone
    // is let go here, never kept.
    if (ended || stopping) {
      granted.getTracks().forEach((t) => t.stop());
      return end();
    }
    stream = granted;
    try {
      peer = platform.createPeer();
      const [track] = stream.getAudioTracks();
      peer.addTrack(track, stream);
      channel = peer.createDataChannel('oai-events');
      channel.onopen = () => {
        if (!ended && !stopping) handlers.onListening();
      };
      channel.onmessage = (message: { data: unknown }) => {
        if (ended || typeof message.data !== 'string') return;
        try {
          onEvent(JSON.parse(message.data));
        } catch {
          // not an event
        }
      };
      channel.onclose = () => {
        if (!ended && !stopping) fail(copy.sessionClosed);
      };
      peer.onconnectionstatechange = () => {
        if (!ended && peer?.connectionState === 'failed') fail(copy.connectFailed);
      };
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      const answer = await answerOffer(offer.sdp ?? '');
      if (ended) return;
      if (!answer.success || !answer.sdp) return fail(answer.error ?? copy.couldNotStart(null));
      await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    } catch (err) {
      if (!ended) fail(copy.couldNotStart(err instanceof Error ? err.message : String(err)));
    }
  })();

  return {
    stop: () => {
      if (ended || stopping) return;
      stopping = true;
      finalizeTimer = setTimeout(end, FINALIZE_TIMEOUT_MS);
      if (channel?.readyState !== 'open') return end();
      // Mute rather than stop the track: the connection stays up for the
      // answer, and nothing more is heard. The commit closes the speech in
      // flight now instead of waiting for the silence detector.
      stream?.getAudioTracks().forEach((t) => { t.enabled = false; });
      commitPending = true;
      channel.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    },
    abort: () => {
      if (ended) return;
      ended = true;
      release();
    },
  };
}
