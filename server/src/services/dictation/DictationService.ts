/**
 * Dictation on the coders' own speech engines — what Claude Code's voice mode
 * and Codex's voice use — instead of the browser's recognizer.
 *
 *   claude   The browser streams 16 kHz PCM to this server (a WebSocket, see
 *            ws/dictationSocket.ts), which relays it to Anthropic's
 *            speech-to-text on the workspace's claude.ai sign-in and relays
 *            the transcript back. The relay is needed: the credential lives
 *            here, and the endpoint is not callable from a page.
 *   codex    A WebRTC transcription session, as Codex opens its realtime
 *            calls: the browser makes the offer, this server posts it to the
 *            ChatGPT backend on the workspace's ChatGPT sign-in and returns
 *            the answer, and the audio and transcript then go browser ⇄
 *            OpenAI directly — this server is in the handshake only.
 *
 * Which engine a field uses is the client's choice (the coder of the chat
 * it is in); `engines()` says which are signed in.
 */
import { openVoiceStream, type VoiceStream, type VoiceStreamHandlers, type VoiceStreamOptions } from './claudeVoiceStream.js';
import type { ClaudeVoiceCredentials, CodexVoiceCredentials } from './coderVoiceCredentials.js';

export type DictationEngineKind = 'claude' | 'codex';

/** What a dictation field may use on this workspace. */
export interface DictationEngines {
  claude: boolean;
  codex: boolean;
}

/** Codex's transcription model for a dictation session — the better of the two its backend accepts. */
export const CODEX_TRANSCRIPTION_MODEL = 'gpt-4o-transcribe';

const CLAUDE_SIGN_IN_REFUSED = 'Claude refused the workspace sign-in for dictation. Sign in to Claude again.';
const POOL_TOKEN_REFUSED = 'RunHQ refused this workspace’s RunHQ pool token for dictation.';

/** Audio heard before the speech service has answered is held, up to this much (~30 s of 16 kHz s16le). */
const MAX_HELD_AUDIO_BYTES = 30 * 16_000 * 2;

/** `en`, `pt-BR`: what a transcription language may look like; anything else is not passed on. */
const LANGUAGE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

export function normalizeDictationLanguage(value: unknown): string | null {
  return typeof value === 'string' && LANGUAGE_RE.test(value) ? value : null;
}

export type CodexCallResult =
  | { ok: true; sdp: string }
  | { ok: false; status: number; error: string };

export interface DictationServiceDeps {
  claude: ClaudeVoiceCredentials;
  codex: CodexVoiceCredentials;
  /** Test seams. */
  openStream?: (options: VoiceStreamOptions, handlers: VoiceStreamHandlers) => VoiceStream;
  fetchImpl?: typeof fetch;
  userAgent?: string;
}

export class DictationService {
  private readonly openStream: NonNullable<DictationServiceDeps['openStream']>;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;

  constructor(private readonly deps: DictationServiceDeps) {
    this.openStream = deps.openStream ?? openVoiceStream;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.userAgent = deps.userAgent ?? 'runhq-dictation';
  }

  engines(): DictationEngines {
    return { claude: this.deps.claude.has(), codex: this.deps.codex.has() };
  }

  /**
   * Get the signed-in engines' credentials ready ahead of the first press:
   * asking codex takes a couple of seconds, and a Claude token past its
   * life waits on the CLI. Asked when a dictation field appears.
   */
  warm(): void {
    const engines = this.engines();
    if (engines.claude) void this.deps.claude.token().catch(() => undefined);
    if (engines.codex) void this.deps.codex.auth().catch(() => undefined);
  }

  /**
   * A stream to Claude's speech-to-text, usable at once: audio sent before
   * the service answers is held and sent when it does, so the first words
   * are not lost to the connection. A token the service refuses at the
   * handshake is replaced once (the CLI refreshes it) before giving up.
   */
  openClaude(options: { language: string }, handlers: VoiceStreamHandlers): VoiceStream {
    const held: Buffer[] = [];
    let heldBytes = 0;
    let upstream: VoiceStream | null = null;
    let ready = false;
    let finalizeAsked: (() => void) | null = null;
    let finished = false;

    const end = () => {
      if (finished) return;
      finished = true;
      held.length = 0;
      finalizeAsked?.();
      handlers.onClose();
    };

    const connect = async (stale?: string): Promise<void> => {
      // A base URL is RunHQ's relay (the RunHQ pool): its failures are RunHQ's, not Claude's.
      const baseUrl = this.deps.claude.baseUrl();
      const via = baseUrl ? 'runhq' : 'anthropic';
      const signInRefused = via === 'runhq' ? POOL_TOKEN_REFUSED : CLAUDE_SIGN_IN_REFUSED;
      const token = await this.deps.claude.token(stale).catch(() => null);
      if (finished) return;
      if (!token) {
        handlers.onError(stale ? signInRefused : 'Claude is not signed in on this workspace.');
        end();
        return;
      }
      let refusedToken = false;
      upstream = this.openStream(
        { accessToken: token, language: options.language, userAgent: this.userAgent, baseUrl, via },
        {
          onReady: () => {
            ready = true;
            for (const chunk of held.splice(0)) upstream?.send(chunk);
            heldBytes = 0;
            handlers.onReady();
            if (finalizeAsked) void upstream?.finalize().then(finalizeAsked);
          },
          onTranscript: handlers.onTranscript,
          onError: (message, detail) => {
            if (!ready && detail?.status === 401) {
              if (!stale) {
                refusedToken = true;
                return;
              }
              // Refused again with the token the CLI just handed over: the sign-in itself is no good.
              handlers.onError(signInRefused, detail);
              return;
            }
            handlers.onError(message, detail);
          },
          onClose: () => {
            if (refusedToken && !finished) {
              void connect(token);
              return;
            }
            end();
          },
        },
      );
    };
    void connect();

    return {
      send(pcm) {
        if (finished || finalizeAsked) return;
        if (ready && upstream) {
          upstream.send(pcm);
          return;
        }
        if (heldBytes + pcm.length > MAX_HELD_AUDIO_BYTES) return;
        held.push(pcm);
        heldBytes += pcm.length;
      },
      finalize() {
        if (finished) return Promise.resolve();
        if (ready && upstream) return upstream.finalize();
        return new Promise<void>((resolve) => { finalizeAsked = resolve; });
      },
      close() {
        const stream = upstream;
        end();
        stream?.close();
      },
    };
  }

  /**
   * Open a Codex transcription session for the browser's WebRTC offer and
   * return the answer. The session only transcribes: there is no model
   * reply, no voice — `type: 'transcription'`.
   */
  async codexCall(offerSdp: string, options: { language: string | null }): Promise<CodexCallResult> {
    const session = {
      type: 'transcription',
      audio: {
        input: {
          noise_reduction: { type: 'near_field' },
          transcription: { model: CODEX_TRANSCRIPTION_MODEL, ...(options.language ? { language: options.language.split('-')[0] } : {}) },
          turn_detection: { type: 'server_vad', silence_duration_ms: 500 },
        },
      },
    };
    const attempt = async (refused: boolean): Promise<CodexCallResult | 'refused'> => {
      const auth = await this.deps.codex.auth(refused).catch((err: unknown) => {
        console.warn(`[Dictation] reading the Codex sign-in failed: ${err instanceof Error ? err.message : err}`);
        return null;
      });
      if (!auth) return { ok: false, status: 409, error: 'Codex is not signed in with ChatGPT on this workspace.' };
      const res = await this.fetchImpl(`${auth.backendOrigin}/backend-api/codex/realtime/calls`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.accessToken}`,
          'ChatGPT-Account-Id': auth.accountId,
          'User-Agent': this.userAgent,
        },
        body: JSON.stringify({ sdp: offerSdp, session }),
      });
      const body = await res.text();
      if (res.ok) return { ok: true, sdp: body };
      if (res.status === 401 && !refused) return 'refused';
      console.warn(`[Dictation] Codex realtime call refused: HTTP ${res.status} ${body.slice(0, 200)}`);
      return { ok: false, status: 502, error: res.status === 401 ? 'ChatGPT refused the workspace sign-in for dictation. Sign in to Codex again.' : `Codex's speech service refused the session (HTTP ${res.status}).` };
    };
    try {
      const first = await attempt(false);
      if (first !== 'refused') return first;
      const second = await attempt(true);
      return second === 'refused' ? { ok: false, status: 502, error: 'ChatGPT refused the workspace sign-in for dictation.' } : second;
    } catch (err) {
      return { ok: false, status: 502, error: `Codex's speech service could not be reached: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
}
