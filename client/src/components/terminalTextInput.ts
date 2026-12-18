/**
 * Soft-keyboard text input bridge for xterm (dictation, autocorrect, predictive
 * and swipe typing, IME).
 *
 * ## Why this exists
 *
 * A PTY is an append-only byte stream. A soft keyboard is not: iOS dictation,
 * autocorrect, predictive text and swipe typing all produce *revisable* text —
 * the field's contents are rewritten as the input method changes its mind.
 * Wiring one to the other only works if something tracks what has already been
 * delivered and translates each revision into a delta.
 *
 * xterm does not. Its input handler forwards `insertText` verbatim and ignores
 * every other `inputType`, so the deletion half of a revision is invisible to
 * it and each revised hypothesis is *appended* rather than replacing the last.
 * Dictating "test" on iOS walks through the hypotheses `t`, `tes`, `test` and
 * then a commit, each one clearing the field and re-inserting the whole word —
 * so the PTY receives `t` + `tes` + `test` + `test`, i.e. `ttestesttest`.
 * (Replayed against a real xterm; it matches the reported output byte for
 * byte.) Autocorrect is the same bug with the opposite sign: it arrives as
 * `insertReplacementText`, which xterm drops outright, so the corrected word
 * never reaches the PTY at all.
 *
 * ## The model
 *
 * Two pieces of state: `delivered`, the text this bridge has sent to the PTY
 * during the current *insertion run*, and `observed`, the field's contents as
 * of the last change an input method reported. On every such change the bridge
 * reconciles the two — backspaces for the characters the input method
 * retracted, bytes for the ones it added — and `delivered` catches up.
 * Reconciling against what was reported rather than against a fresh read of
 * the field is what keeps the bridge honest when something else writes to it:
 * xterm empties the textarea on blur, and a live read there would backspace
 * over the whole line. Because the reconciliation is a diff, applying it twice
 * is a no-op — which is what makes the handful of overlapping browser events
 * (`compositionend` before or after the trailing `input`, depending on the
 * engine) safe to handle naively.
 *
 * Reconciliation is coalesced to one animation frame, the same quantum the
 * viewport already batches output on. A revision arrives as a burst of events —
 * the old text deleted, the new text inserted — and diffing only the settled
 * result turns `t` → `tes` into the two characters that actually changed
 * instead of erasing and retyping the line in front of the user.
 *
 * The field only mirrors the tail of the line while its caret is at the end
 * of it. A change that leaves the caret elsewhere — committing an IME
 * candidate can — is not expressible as an end-diff, so the bridge falls back
 * to the text the input method said it inserted and stops modelling the line
 * rather than reordering it.
 *
 * ## The safety invariant
 *
 * **The bridge only ever retracts text it delivered itself, in the current
 * run.** Anything that can move the cursor or rewrite the line underneath it —
 * Enter, Tab, arrows, a Ctrl chord, a paste, an accessory-bar key, losing
 * focus — ends the run: pending text is flushed, `delivered` goes back to
 * empty and the field is cleared. A later retraction can then only ever reach
 * text typed after that point, never whatever the shell or a TUI put on the
 * line.
 *
 * ## How it takes over from xterm
 *
 * Two supported seams, both verified against a real xterm instance:
 *
 *  - Text events (`input`, `composition*`) are caught on the *document* in the
 *    capture phase, which runs before the listeners xterm binds on the
 *    textarea itself, and stopped there. xterm never sees them.
 *  - Printable keystrokes are withheld from xterm by
 *    `attachCustomKeyEventHandler` (see `handleKeyEvent`), which suppresses
 *    xterm's byte emission without calling `preventDefault` — so the character
 *    still lands in the textarea, where the same reconciliation picks it up.
 *    One path for all text, whatever produced it.
 */

/** DEL — what a terminal line editor treats as "rub out one character". */
export const DEL = '\x7f';

/** Carriage return — what Enter sends to a PTY. */
export const CR = '\r';

/**
 * `inputType`s that mean "a newline was inserted". A textarea takes Return
 * literally; a terminal wants CR and an ended line.
 */
const LINE_BREAK_INPUT_TYPES = new Set(['insertLineBreak', 'insertParagraph']);

/**
 * The bytes that carry a PTY currently holding `delivered` to `pending`:
 * one DEL per code point retracted from the end, then the code points added.
 *
 * Works in code points rather than UTF-16 units so a surrogate pair is never
 * split down the middle — an astral character is one thing the user said and
 * one thing the line editor rubs out.
 */
export function reconcile(delivered: string, pending: string): string {
  const before = Array.from(delivered);
  const after = Array.from(pending);
  let shared = 0;
  while (shared < before.length && shared < after.length && before[shared] === after[shared]) {
    shared++;
  }
  return DEL.repeat(before.length - shared) + after.slice(shared).join('');
}

/**
 * A textarea takes the Return key as a literal newline; the terminal has
 * already been sent CR for it by `submitLine`. Stripping them keeps the two
 * views of the pending text in agreement.
 */
function withoutLineBreaks(value: string): string {
  return value.replace(/[\r\n]/g, '');
}

export interface TerminalTextInputHost {
  /** xterm's helper textarea — the element the soft keyboard actually edits. */
  textarea: HTMLTextAreaElement;
  /** Deliver bytes to the PTY. */
  send(bytes: string): void;
  /**
   * Mark real user engagement. The bridge is the only witness to it for soft
   * keyboards: with printable keys withheld from xterm, `onKey` never fires.
   */
  signalUserInput(): void;
  /** Called after bytes are delivered, for following the output. */
  onDeliver?(): void;
  /** Injectable for tests. */
  document?: Document;
}

/**
 * Owns the text half of a terminal's input for the lifetime of one attachment.
 * Construct it after `terminal.open()`, route xterm's custom key handler
 * through `handleKeyEvent`, and `dispose()` it with the terminal.
 */
export class TerminalTextInput {
  private readonly _textarea: HTMLTextAreaElement;
  private readonly _doc: Document;
  private readonly _host: TerminalTextInputHost;

  /** Text delivered to the PTY during the current insertion run. */
  private _delivered = '';
  /**
   * The field's contents as of the last event that reported a change to us.
   *
   * Reconciliation runs against this rather than against a fresh read of the
   * textarea, because the bridge is not the only thing that writes to it:
   * xterm empties it on blur (before our own blur listener, which it
   * registered first) and fills it with the selection for middle-click paste.
   * Diffing against a field somebody else just emptied would backspace over
   * the whole line. Only a change an input method reported counts.
   */
  private _observed = '';
  /**
   * Whether the caret sat at the end of `_observed`.
   *
   * The terminal's cursor is at the end of `delivered`, so the field only
   * mirrors the tail of the line while its caret is at the end too. A change
   * that leaves the caret anywhere else cannot be expressed as an end-diff —
   * committing an IME candidate can leave it at the start, and diffing then
   * would put the next character in front of the committed text instead of
   * after it.
   */
  private _observedAtEnd = true;
  /**
   * What the input method said it inserted, for when the field cannot be
   * diffed and the raw insertion is the only thing left to go on.
   */
  private _inserted = '';
  /**
   * Set when a composition has just ended. Some engines fill the field only
   * after compositionend has propagated, so that one flush — and only that
   * one — has to read the field itself.
   */
  private _observedIsStale = false;
  /** True between compositionstart and compositionend. */
  private _composing = false;
  private _frame: number | null = null;
  private _disposed = false;

  private readonly _onInput = (ev: Event): void => this._handleInput(ev as InputEvent);
  private readonly _onCompositionStart = (ev: Event): void => this._handleCompositionStart(ev);
  private readonly _onCompositionOther = (ev: Event): void => this._handleCompositionOther(ev);
  private readonly _onBlur = (): void => this.endRun();

  constructor(host: TerminalTextInputHost) {
    this._host = host;
    this._textarea = host.textarea;
    this._doc = host.document ?? host.textarea.ownerDocument;

    // Capture phase on the document: an ancestor's capture listener runs
    // before the target's own listeners regardless of when it was registered,
    // which is the only way to preempt handlers xterm bound during open().
    this._doc.addEventListener('input', this._onInput, true);
    this._doc.addEventListener('compositionstart', this._onCompositionStart, true);
    this._doc.addEventListener('compositionupdate', this._onCompositionOther, true);
    this._doc.addEventListener('compositionend', this._onCompositionOther, true);
    this._textarea.addEventListener('blur', this._onBlur);
  }

  /** Text this bridge believes the PTY holds for the current run. */
  public get delivered(): string {
    return this._delivered;
  }

  public dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._cancelScheduledFlush();
    this._doc.removeEventListener('input', this._onInput, true);
    this._doc.removeEventListener('compositionstart', this._onCompositionStart, true);
    this._doc.removeEventListener('compositionupdate', this._onCompositionOther, true);
    this._doc.removeEventListener('compositionend', this._onCompositionOther, true);
    this._textarea.removeEventListener('blur', this._onBlur);
  }

  /**
   * Close the current insertion run: deliver whatever is still pending, then
   * forget it. For every event that can change the line behind our back — a
   * cursor key, a Ctrl chord, an accessory-bar key, losing focus — so that
   * nothing after it can retract text the run no longer owns.
   */
  public endRun(): void {
    if (this._disposed) return;
    this._flushNow();
    this._clear();
  }

  /**
   * Close the run *without* delivering what is pending, for the cases where
   * the bytes have already gone to the PTY by another route (a paste xterm
   * handled, a keystroke the accessory bar's sticky Ctrl rewrote).
   */
  public abandonRun(): void {
    if (this._disposed) return;
    this._cancelScheduledFlush();
    this._clear();
  }

  /** Deliver everything still pending, then CR, then end the run. */
  public submitLine(): void {
    if (this._disposed) return;
    this._flushNow();
    this._deliver(CR);
    this._clear();
  }

  /**
   * xterm's `attachCustomKeyEventHandler` contract: `false` withholds the key
   * from xterm. Text keys are withheld and reach the PTY through the textarea
   * instead; everything else is xterm's, and closes the run first.
   */
  public handleKeyEvent(ev: KeyboardEvent): boolean {
    if (this._disposed) return true;

    // keyup produces no bytes in xterm; leaving it alone keeps its focus and
    // cursor-style handling working. Checked first because a soft keyboard can
    // report every key — keyups included — as the composition keyCode.
    if (ev.type === 'keyup') return true;

    // Mid-composition every key belongs to the input method. xterm's own
    // composition helper is suppressed, so it must not read these as bytes,
    // and the run must survive them intact.
    if (this._composing || ev.isComposing || ev.keyCode === 229) return false;

    const chord = ev.ctrlKey || ev.metaKey || ev.altKey;

    if (!chord && ev.key === 'Enter') {
      // preventDefault is load-bearing: without it the textarea also takes the
      // Return as a literal newline and fires the line-break `input` event
      // handled below, submitting the line a second time.
      if (ev.type === 'keydown') {
        ev.preventDefault();
        this.submitLine();
      }
      return false;
    }

    if (!chord && ev.key === 'Backspace') {
      // With text pending, the field shrinks and the reconciliation turns that
      // into DEL. With nothing pending the key means "delete what was already
      // on the line" — text this run never delivered — which is xterm's to
      // send, and the invariant says we must not.
      return this._delivered.length === 0;
    }

    // Printable: the textarea owns it, and `input` will deliver it.
    if (!chord && ev.key.length === 1) return false;

    // Arrows, Tab, Escape, Ctrl chords, function keys — any of them can move
    // the cursor or rewrite the line, so the run's model of it is void.
    if (ev.type === 'keydown') this.endRun();
    return true;
  }

  private _handleInput(ev: InputEvent): void {
    if (this._disposed || ev.target !== this._textarea) return;
    // From here on this event is ours; xterm must not also interpret it.
    ev.stopPropagation();

    if (ev.inputType === 'insertFromPaste') {
      // xterm's own paste listener has already sent the clipboard text (and
      // may have bracketed it). The browser then drops the same text into the
      // textarea. Re-sending it would double the paste and retracting it would
      // mean backspacing over bracketing bytes, so the run simply ends here.
      this.abandonRun();
      return;
    }

    if (LINE_BREAK_INPUT_TYPES.has(ev.inputType)) {
      // A Return that arrived without a keydown we could preventDefault —
      // some soft keyboards report every key as the composition keyCode.
      this.submitLine();
      return;
    }

    // Mid-composition the text is still being chosen. Streaming it would type
    // an IME's phonetic reading into the shell and then backspace over it;
    // compositionend flushes the committed text instead.
    if (this._composing || ev.isComposing) return;

    this._readField();
    this._inserted = ev.data ?? '';
    this._scheduleFlush();
  }

  private _handleCompositionStart(ev: Event): void {
    if (this._disposed || ev.target !== this._textarea) return;
    ev.stopPropagation();
    this._composing = true;
  }

  private _handleCompositionOther(ev: Event): void {
    if (this._disposed || ev.target !== this._textarea) return;
    ev.stopPropagation();
    if (ev.type !== 'compositionend') return;
    this._composing = false;
    // Never flush inline here: some engines update the textarea only after
    // compositionend has propagated, and reading it now would deliver the
    // IME's reading and then backspace over it. The scheduled flush runs after
    // the current task on every engine, and reads the field itself because
    // the committed text may never be reported by an input event.
    this._observedIsStale = true;
    this._inserted = (ev as CompositionEvent).data ?? '';
    this._scheduleFlush();
  }

  private _scheduleFlush(): void {
    if (this._frame !== null) return;
    this._frame = requestAnimationFrame(() => {
      this._frame = null;
      this._flush();
    });
  }

  private _cancelScheduledFlush(): void {
    if (this._frame === null) return;
    cancelAnimationFrame(this._frame);
    this._frame = null;
  }

  private _flushNow(): void {
    this._cancelScheduledFlush();
    this._flush();
  }

  /** Read the field and note whether its caret is at the end of it. */
  private _readField(): void {
    const value = this._textarea.value;
    this._observed = value;
    this._observedAtEnd =
      this._textarea.selectionStart === value.length && this._textarea.selectionEnd === value.length;
  }

  /** Reconcile the PTY against the last field contents an input method reported. */
  private _flush(): void {
    if (this._disposed) return;
    if (this._observedIsStale) {
      this._observedIsStale = false;
      this._readField();
    }

    if (!this._observedAtEnd) {
      // The field has stopped mirroring the tail of the line, so a diff would
      // order the characters wrongly. Deliver what the input method said it
      // inserted — the one thing still unambiguous — and stop modelling the
      // line; the next keystroke opens a fresh run that appends to it.
      const inserted = this._inserted;
      this.abandonRun();
      if (inserted) this._deliver(inserted);
      return;
    }

    const pending = withoutLineBreaks(this._observed);
    const bytes = reconcile(this._delivered, pending);
    // Recorded before delivering: `send` may close the run re-entrantly (the
    // accessory bar's sticky Ctrl rewrites the byte it is handed).
    this._delivered = pending;
    this._inserted = '';
    if (bytes) this._deliver(bytes);
  }

  private _clear(): void {
    this._delivered = '';
    this._observed = '';
    this._observedAtEnd = true;
    this._inserted = '';
    this._observedIsStale = false;
    this._composing = false;
    if (this._textarea.value !== '') this._textarea.value = '';
  }

  private _deliver(bytes: string): void {
    this._host.send(bytes);
    this._host.signalUserInput();
    this._host.onDeliver?.();
  }
}
