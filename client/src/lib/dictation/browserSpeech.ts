import { describeMicrophoneError, type DictationHandlers, type DictationSession, type DictationTranscript } from './types';

/**
 * The browser's own recognizer (Web Speech API) as a dictation engine.
 *
 * One session is a fresh recognizer, running continuously with interim
 * results, until the person stops it or the service gives up (silence, a lost
 * connection). Support is the browser's (Chrome, Edge, Safari; not Firefox).
 *
 * Left alone the recognizer listens to the system's default input. Given a
 * microphone (`openMicrophone`) it is started on that device's track — the
 * spec's `start(audioTrack)`, Chrome 135+; a browser without it ignores the
 * track and keeps to the default.
 */

// TypeScript's DOM library declares the result types but not the recognizer
// itself (it is still vendor-prefixed in WebKit), so the surface used here is
// declared locally.
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: SpeechRecognitionResultList }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(audioTrack?: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
}
export type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

export function findRecognizer(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: SpeechRecognitionConstructor; webkitSpeechRecognition?: SpeechRecognitionConstructor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * The recognizer's error codes, in words. Silence and the user's own abort end
 * the session without being anything to report.
 */
function describeError(code: string): string | null {
  switch (code) {
    case 'no-speech':
    case 'aborted':
      return null;
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone access is blocked. Allow the microphone for this site to dictate.';
    case 'audio-capture':
      return 'No microphone was found.';
    case 'network':
      return 'Dictation needs a network connection to the speech service.';
    case 'language-not-supported':
      return 'Dictation is not available for this language.';
    default:
      return `Dictation failed (${code}).`;
  }
}

/**
 * Chrome on Android, in continuous mode, does not revise a phrase in place as
 * the spec says: every partial arrives as a NEW entry, already flagged final,
 * repeating the phrase so far ("hello", "hello", "hello mike", "hello mike
 * testing"). Read as the spec's segments, one "hello Mike testing" became
 * "hello hello … hello mike testing hello mike testing".
 *
 * Those copies do carry a confidence of 0; only the phrase the service
 * actually settles on scores above it. That is the engine's own signal, so the
 * Android reading trusts it rather than comparing words (a later copy may
 * revise an earlier word, and a person may well repeat themselves). Other
 * engines are read by the spec — Safari, for one, reports 0 for real finals.
 *
 * Client hints name the platform where offered (Chrome on a large Android
 * tablet asks for desktop sites, so its UA string reads as Linux); the
 * user-agent string keeps "Android" under Chrome's UA reduction elsewhere.
 */
export function sendsPartialCopies(): boolean {
  if (typeof navigator === 'undefined') return false;
  const hinted = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform;
  if (hinted) return hinted === 'Android';
  return /\bAndroid\b/.test(navigator.userAgent);
}

/**
 * Fold a result list into the settled text and the tail still being recognised.
 *
 * Per the spec each entry is its own stretch of speech: the final ones are
 * settled, the rest are the tail. From an engine that sends partial copies
 * (see `sendsPartialCopies`) only a final with a real confidence is settled;
 * every other entry is a copy of the phrase in flight, each repeating it so
 * far, so the tail is the latest one after the last settled phrase, and the
 * copies before a settled phrase were drafts of it.
 */
function readTranscript(results: SpeechRecognitionResultList, partialCopies: boolean): DictationTranscript {
  const final: string[] = [];
  let interim: string[] = [];
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    // Services differ on whether a later phrase carries its own leading
    // space; segments are trimmed and joined here so the spacing is ours.
    const text = result[0]?.transcript.trim();
    if (!text) continue;
    const settled = result.isFinal && (!partialCopies || result[0].confidence > 0);
    if (settled) {
      final.push(text);
      if (partialCopies) interim = [];
    } else if (partialCopies) {
      interim = [text];
    } else {
      interim.push(text);
    }
  }
  return { final: final.join(' '), interim: interim.join(' ') };
}

export function startBrowserDictation(
  Recognizer: SpeechRecognitionConstructor,
  partialCopies: boolean,
  handlers: DictationHandlers,
  /** The chosen microphone's track; absent, the recognizer opens the default itself. */
  openMicrophone?: () => Promise<MediaStreamTrack>,
): DictationSession {
  const rec = new Recognizer();
  rec.continuous = true;
  rec.interimResults = true;
  // An aborted session's remaining events (the service still fires `end`,
  // sometimes a late `result`) are dropped here.
  let aborted = false;
  // Stopped while the chosen microphone was still opening.
  let stopped = false;
  let started = false;
  let track: MediaStreamTrack | null = null;
  let failure: string | null = null;
  const releaseTrack = () => {
    track?.stop();
    track = null;
  };
  const finish = () => {
    releaseTrack();
    if (failure) handlers.onError(failure);
    handlers.onEnd();
  };
  rec.onresult = (event) => {
    if (!aborted) handlers.onTranscript(readTranscript(event.results, partialCopies));
  };
  rec.onerror = (event) => {
    if (!aborted) failure = describeError(event.error);
  };
  rec.onend = () => {
    if (aborted) return;
    finish();
  };
  const begin = (audioTrack?: MediaStreamTrack): boolean => {
    try {
      if (audioTrack) rec.start(audioTrack);
      else rec.start();
    } catch (err) {
      aborted = true;
      releaseTrack();
      handlers.onError(`Dictation could not start: ${err instanceof Error ? err.message : String(err)}`);
      handlers.onEnd();
      return false;
    }
    started = true;
    handlers.onListening();
    return true;
  };

  if (!openMicrophone) {
    if (!begin()) return { stop: () => undefined, abort: () => undefined };
  } else {
    void openMicrophone().then(
      (opened) => {
        if (aborted || stopped) {
          opened.stop();
          if (!aborted) {
            aborted = true;
            handlers.onEnd();
          }
          return;
        }
        track = opened;
        begin(opened);
      },
      (err) => {
        if (aborted) return;
        aborted = true;
        handlers.onError(describeMicrophoneError(err));
        handlers.onEnd();
      },
    );
  }
  return {
    stop: () => {
      if (aborted) return;
      if (started) rec.stop();
      else stopped = true;
    },
    abort: () => {
      if (aborted) return;
      aborted = true;
      releaseTrack();
      if (started) rec.abort();
    },
  };
}
