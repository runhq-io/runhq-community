/**
 * One dictation session, whichever engine hears it.
 *
 * An engine is started with handlers and answers with a session the caller
 * can stop or abort. Every engine reports the same way: the transcript of the
 * whole session so far, as the part it has settled and the tail it is still
 * revising, so a field can re-render its dictated text from each report.
 */

import type { DictationCloudEngine } from '@runhq/server-protocol';

// The session contract and transcript joining are shared with the RunHQ app.
export { transcriptOf } from '@runhq/ui/lib/dictation/types';
export type { DictationTranscript, DictationHandlers, DictationSession } from '@runhq/ui/lib/dictation/types';

/**
 * Which engine hears the person:
 *   claude    Claude's speech-to-text (Claude Code's voice mode), on the workspace's Claude sign-in
 *   codex     Codex's (OpenAI's transcription), on the workspace's ChatGPT sign-in
 *   elevenlabs, deepgram, openai   that service, on RunHQ's key, billed by the second
 *   browser   the browser's own recognizer (Web Speech API)
 */
export type DictationEngineKind = 'claude' | 'codex' | DictationCloudEngine | 'browser';

/** A microphone that could not be opened, in words. */
export function describeMicrophoneError(err: unknown): string {
  const name = err instanceof DOMException || err instanceof Error ? err.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access is blocked. Allow the microphone for this site to dictate.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found.';
    case 'NotReadableError':
      return 'The microphone is in use by another application.';
    default:
      return `The microphone could not be opened: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** The language the person speaks, as the engines take it (`en-US`). */
export function dictationLanguage(): string {
  return (typeof navigator !== 'undefined' && navigator.language) || 'en';
}
