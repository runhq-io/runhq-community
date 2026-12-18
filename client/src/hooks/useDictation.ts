import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  browserDictationSupported,
  chooseEngine,
  knownCoderEngines,
  lastCoderEngines,
  loadCoderEngines,
  startDictation,
  type CoderEngineKind,
  type CoderEngines,
} from '../lib/dictation/engines';
import type { DictationEngineKind, DictationSession, DictationTranscript } from '../lib/dictation/types';
import { dictatedField, type DictatedField } from '@runhq/ui/lib/dictation/field';

export type { DictationTranscript } from '../lib/dictation/types';

/**
 * Dictation into a text field.
 *
 * One `start()` is one session, on one engine (lib/dictation): the coders'
 * own speech engines — Claude's, Codex's — when the workspace is signed in to
 * them, else the browser's recognizer. A field may prefer a coder (a chat's
 * composer prefers its own coder's engine). The session runs until the user
 * stops it or the engine gives up. The transcript is reported as two parts —
 * what the engine has settled on and the tail it is still revising — so the
 * field can show words as they are spoken, with the tail replaced (not
 * appended to) by each later result. What is on screen when a session ends
 * stays there; the caller decides what to do with it.
 *
 * `stop()` lets the engine finish the phrase in flight; `abort()` drops it,
 * for when the field's text is replaced by another draft. `finish()` is `stop()`
 * that can be waited on: sending mid-dictation sends what was said, all of it,
 * the same as pressing stop and then send.
 */

export interface DictationOptions {
  /** Called on every result the engine delivers while a session is live. */
  onTranscript: (transcript: DictationTranscript) => void;
  /** The coder whose engine to use first, when the workspace is signed in to it. */
  engine?: CoderEngineKind;
}

export interface Dictation {
  /** Some engine can hear the person here. */
  supported: boolean;
  /** A session is live: started and not yet ended. */
  listening: boolean;
  /** Live, but the engine is still connecting — speech is not heard yet. */
  connecting: boolean;
  /** The engine in use, or the one a press would use. */
  engine: DictationEngineKind | null;
  /** Why the last session failed, in words for the user; cleared by the next start. */
  error: string | null;
  /**
   * A session is live right now. Unlike `listening` it does not wait for a
   * render, so a callback can read it without depending on that state.
   */
  live: () => boolean;
  start: () => void;
  stop: () => void;
  /**
   * `stop()`, settled once the session is over — its last words delivered,
   * or dropped by an abort. Settled at once when nothing is live. The engines
   * bound how long the last words may take.
   */
  finish: () => Promise<void>;
  abort: () => void;
  clearError: () => void;
}

/** One live session; whoever waits on `finish()` is let go when it is over. */
interface ActiveSession {
  session: DictationSession | null;
  ended: Array<() => void>;
}

function release(active: ActiveSession): void {
  const waiting = active.ended.splice(0);
  for (const done of waiting) done();
}

const NO_CODERS: CoderEngines = { claude: false, codex: false };

// The joining rule is shared with the RunHQ app; re-exported for this hook's callers.
export { joinDictation } from '@runhq/ui';

export function useDictation({ onTranscript, engine: preferred }: DictationOptions): Dictation {
  const [browser] = useState(browserDictationSupported);
  const [coders, setCoders] = useState<CoderEngines | null>(knownCoderEngines);
  const [listening, setListening] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [activeEngine, setActiveEngine] = useState<DictationEngineKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The live session. Its engine's reports are tied to it, so an aborted
  // session's late events cannot reach the state of a new one.
  const activeRef = useRef<ActiveSession | null>(null);
  // Read through refs so a new identity neither restarts the session nor is
  // missed by one already running.
  const onTranscriptRef = useRef(onTranscript);
  useEffect(() => {
    onTranscriptRef.current = onTranscript;
  }, [onTranscript]);
  const preferredRef = useRef(preferred);
  preferredRef.current = preferred;

  useEffect(() => {
    if (knownCoderEngines()) return;
    let live = true;
    void loadCoderEngines().then((loaded) => {
      if (live) setCoders(loaded);
    });
    return () => {
      live = false;
    };
  }, []);

  const start = useCallback(() => {
    if (activeRef.current) return;
    setError(null);
    const active: ActiveSession = { session: null, ended: [] };
    activeRef.current = active;
    setListening(true);
    setConnecting(true);
    const isCurrent = () => activeRef.current === active;

    const launch = (available: CoderEngines) => {
      if (!isCurrent()) return;
      const kind = chooseEngine(preferredRef.current, available, browser);
      if (!kind) {
        activeRef.current = null;
        setListening(false);
        setConnecting(false);
        setError('Dictation is not available in this browser.');
        release(active);
        return;
      }
      setActiveEngine(kind);
      let failure: string | null = null;
      active.session = startDictation(kind, {
        onListening: () => {
          if (isCurrent()) setConnecting(false);
        },
        onTranscript: (transcript) => {
          if (isCurrent()) onTranscriptRef.current(transcript);
        },
        onError: (message) => {
          if (isCurrent()) failure = message;
        },
        onEnd: () => {
          if (!isCurrent()) return;
          activeRef.current = null;
          setListening(false);
          setConnecting(false);
          setActiveEngine(null);
          if (failure) setError(failure);
          release(active);
        },
      });
    };

    // Which engines the workspace has is usually known by the first press,
    // and the press starts on it at once — inside the click, where browsers
    // let the microphone and their recognizer start — while a stale answer is
    // refreshed for the next one. Only a press before anything was ever
    // loaded waits for it.
    const last = lastCoderEngines();
    if (last) {
      launch(last);
      if (!knownCoderEngines()) void loadCoderEngines().then(setCoders);
    } else
      void loadCoderEngines().then((loaded) => {
        setCoders(loaded);
        launch(loaded);
      });
  }, [browser]);

  const abort = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    activeRef.current = null;
    active.session?.abort();
    setListening(false);
    setConnecting(false);
    setActiveEngine(null);
    release(active);
  }, []);

  const stop = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    // Stopped before an engine was even chosen: nothing was heard to keep.
    if (active.session) active.session.stop();
    else abort();
  }, [abort]);

  const finish = useCallback((): Promise<void> => {
    const active = activeRef.current;
    if (!active) return Promise.resolve();
    const over = new Promise<void>((resolve) => active.ended.push(resolve));
    stop();
    return over;
  }, [stop]);

  const clearError = useCallback(() => setError(null), []);
  const live = useCallback(() => activeRef.current !== null, []);

  useEffect(() => () => {
    // Unmounting mid-session: the microphone must not stay open for a field
    // that no longer exists.
    const active = activeRef.current;
    activeRef.current = null;
    active?.session?.abort();
    if (active) release(active);
  }, []);

  const engine = activeEngine ?? chooseEngine(preferred, coders ?? NO_CODERS, browser);
  return { supported: engine !== null, listening, connecting, engine, error, live, start, stop, finish, abort, clearError };
}

export interface FieldDictation extends Omit<Dictation, 'finish'> {
  /** Start listening after the field's current text, or stop the session in flight. */
  toggle: () => void;
  /** Start listening after the field's current text; nothing while a session is live. */
  listen: () => void;
  /**
   * The person edited the field to `text` — typing, a picked mention, a
   * completed command. The field takes it, and a live session keeps
   * listening: what it hears next goes after the edit, which is never
   * overwritten (see `dictatedField`).
   */
  edit: (text: string) => void;
  /**
   * What the field says once dictation is over — the call a send makes
   * first. Mid-session it stops listening and waits for the words in flight
   * to land (as the stop button does) rather than sending what was heard so
   * far; with nothing live it is the field's text at once. `null` when a
   * finish is already being waited on: that earlier caller sends, not this
   * one (a second press of Send while the last words land).
   */
  finish: () => Promise<string | null>;
  /**
   * A `finish()` is waiting on the last words of a live session — the send
   * was pressed and registered. The button pressed shows it is working.
   */
  finishing: boolean;
}

/**
 * Dictation bound to one text field: the spoken words go after what was in
 * the field when the session started, and every result re-renders the whole
 * tail (the interim part is revised, not appended), so that base is
 * remembered at `toggle()` rather than read back from the field.
 *
 * The field passes the person's own edits through `edit()` — the microphone
 * stays on while they correct what it heard — calls `abort()` only when its
 * text is replaced by another draft, and sends what `finish()` answers, so a
 * send mid-dictation sends all that was said and no late result can rewrite it.
 *
 * Given the field (`fieldRef`), each result also scrolls it to the end once
 * rendered: the words are spoken at the end, so that is where the person is
 * looking, even when the field has grown to its cap and scrolls inside —
 * unless the person's caret is in the text, correcting it: then the caret
 * stays where it was and nothing scrolls. A result that lands while the
 * person is composing a character (an input method) waits for the
 * composition to end, so the field is not rewritten under it.
 */
export function useFieldDictation({
  value,
  onChange,
  onTranscript,
  fieldRef,
  engine,
}: {
  value: string;
  onChange: (next: string) => void;
  /** Runs after `onChange` on every result, e.g. to signal typing. */
  onTranscript?: () => void;
  fieldRef?: RefObject<HTMLTextAreaElement | null>;
  /** The coder whose speech engine to use first (see `useDictation`). */
  engine?: CoderEngineKind;
}): FieldDictation {
  const dictatedRef = useRef<DictatedField>(dictatedField(value));
  // The field's text as of the latest render or dictated result, whichever
  // came last — what `finish()` answers with, before React re-renders.
  const textRef = useRef(value);
  textRef.current = value;
  // Set by a result, consumed by the layout pass that renders it — so only
  // dictated text moves the scroll position or the caret, never the person's
  // own edits. `keepCaret` is where the person's caret was, when it was in
  // the text rather than at its end.
  const revealEndRef = useRef(false);
  const keepCaretRef = useRef<{ start: number; end: number } | null>(null);
  // An input method is composing in the field; the latest result waits for it.
  const composingRef = useRef(false);
  const pendingRef = useRef<DictationTranscript | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const render = useCallback((transcript: DictationTranscript) => {
    const next = dictatedRef.current.heard(transcript);
    // Nothing to render: no layout pass will run to consume the refs below.
    if (next === textRef.current) return;
    const el = fieldRef?.current;
    const focused = !!el && el.ownerDocument.activeElement === el;
    keepCaretRef.current = focused && el.selectionEnd < el.value.length
      ? { start: el.selectionStart, end: el.selectionEnd }
      : null;
    revealEndRef.current = keepCaretRef.current === null;
    textRef.current = next;
    onChangeRef.current(next);
    onTranscriptRef.current?.();
  }, [fieldRef]);
  const dictation = useDictation({
    engine,
    onTranscript: (transcript) => {
      if (composingRef.current) pendingRef.current = transcript;
      else render(transcript);
    },
  });
  const { live, start, stop, abort: abortSession, finish: finishSession } = dictation;
  // A result held for a composition lands once it ends — or now, when the
  // session's text is wanted (a send) — unless the session was dropped.
  const flush = useCallback(() => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (pending) render(pending);
  }, [render]);
  const abort = useCallback(() => {
    pendingRef.current = null;
    abortSession();
  }, [abortSession]);
  useEffect(() => {
    const el = fieldRef?.current;
    if (!el) return;
    const begin = () => { composingRef.current = true; };
    const done = () => {
      composingRef.current = false;
      flush();
    };
    el.addEventListener('compositionstart', begin);
    el.addEventListener('compositionend', done);
    return () => {
      el.removeEventListener('compositionstart', begin);
      el.removeEventListener('compositionend', done);
    };
  }, [fieldRef, flush]);
  // Declared after any auto-grow the caller runs first, so the height is
  // final when this measures.
  useLayoutEffect(() => {
    const el = fieldRef?.current;
    const caret = keepCaretRef.current;
    keepCaretRef.current = null;
    if (caret) {
      const max = el?.value.length ?? 0;
      el?.setSelectionRange(Math.min(caret.start, max), Math.min(caret.end, max));
    }
    if (!revealEndRef.current) return;
    revealEndRef.current = false;
    if (el) el.scrollTop = el.scrollHeight;
  }, [value, fieldRef]);
  const listen = useCallback(() => {
    if (live()) return;
    dictatedRef.current = dictatedField(textRef.current);
    pendingRef.current = null;
    start();
  }, [live, start]);
  const edit = useCallback((text: string) => {
    if (live()) dictatedRef.current.edited(text);
    textRef.current = text;
    onChangeRef.current(text);
  }, [live]);
  const toggle = useCallback(() => {
    if (live()) stop();
    else listen();
  }, [live, listen, stop]);
  const finishingRef = useRef(false);
  const [finishing, setFinishing] = useState(false);
  const finish = useCallback(async (): Promise<string | null> => {
    if (finishingRef.current) return null;
    finishingRef.current = true;
    // Only a live session is waited on; with nothing live the answer is
    // immediate and nothing should flicker.
    if (live()) setFinishing(true);
    try {
      await finishSession();
      flush();
    } finally {
      finishingRef.current = false;
      setFinishing(false);
    }
    return textRef.current;
  }, [finishSession, flush, live]);
  return { ...dictation, abort, toggle, listen, edit, finish, finishing };
}
