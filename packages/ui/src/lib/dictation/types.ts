/**
 * One dictation session, whichever engine hears it — shared by the web
 * console (client/src/lib/dictation) and the RunHQ app (apps/mobile/src/dictation).
 *
 * An engine is started with handlers and answers with a session the caller
 * can stop or abort. Every engine reports the same way: the transcript of the
 * whole session so far, as the part it has settled and the tail it is still
 * revising, so a field can re-render its dictated text from each report.
 */

export interface DictationTranscript {
  /** Everything the engine has finalised this session, space-joined. */
  final: string;
  /** The phrase still being recognised — replaced, not appended, by the next report. */
  interim: string;
}

export interface DictationHandlers {
  /** Audio from now on will be transcribed. */
  onListening: () => void;
  onTranscript: (transcript: DictationTranscript) => void;
  /** Why the session failed, in words for the person. At most once, before `onEnd`. */
  onError: (message: string) => void;
  /** The session is over. Exactly once — unless it was aborted, after which nothing is reported. */
  onEnd: () => void;
}

export interface DictationSession {
  /** Stop listening; the words in flight still land, then the session ends. */
  stop: () => void;
  /** Drop it now: microphone released, nothing more reported. */
  abort: () => void;
}

/** Joins settled segments and the tail into the transcript an engine reports. */
export function transcriptOf(settled: readonly string[], tail: readonly string[]): DictationTranscript {
  const clean = (parts: readonly string[]) => parts.map((p) => p.trim()).filter(Boolean).join(' ');
  return { final: clean(settled), interim: clean(tail) };
}

/**
 * Put dictated text after what was already typed, separated by one space
 * unless the typed text already ends in whitespace (or is empty). The typed
 * text itself is never altered.
 */
export function joinDictation(typed: string, dictated: string): string {
  if (!dictated) return typed;
  if (!typed || /\s$/.test(typed)) return typed + dictated;
  return `${typed} ${dictated}`;
}
