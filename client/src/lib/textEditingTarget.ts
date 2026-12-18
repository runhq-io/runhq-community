/** `<input>` types whose caret the arrow keys do not move. */
const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
]);

/**
 * Whether a key event aimed at `event`'s target belongs to text editing — an
 * editable `<input>`, `<textarea>` or contenteditable (CodeMirror is one) —
 * so a global shortcut must leave chords the browser uses for caret movement
 * and selection (Ctrl+Shift+Left/Right = extend the selection by a word)
 * to the field.
 *
 * xterm's hidden helper textarea is not text editing: a terminal has no
 * selection the arrows extend — xterm turns the keys into escape sequences —
 * so app shortcuts keep working while a terminal has focus.
 *
 * The event's composed path is read rather than `event.target`, which a
 * document listener sees retargeted to the shadow host.
 */
export function isTextEditingKeyEvent(event: Event): boolean {
  const target = event.composedPath()[0] ?? event.target;
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLTextAreaElement) {
    return !target.readOnly && !target.disabled && !target.classList.contains('xterm-helper-textarea');
  }
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has(target.type) && !target.readOnly && !target.disabled;
  }
  return target.isContentEditable;
}

/**
 * Whether a key event is aimed at a terminal (xterm's hidden helper
 * textarea). Terminals own editing chords such as Ctrl+Backspace (delete the
 * previous word), so a global shortcut that reuses one must step aside here
 * even though {@link isTextEditingKeyEvent} lets arrow chords through.
 */
export function isTerminalKeyEvent(event: Event): boolean {
  const target = event.composedPath()[0] ?? event.target;
  return target instanceof HTMLTextAreaElement && target.classList.contains('xterm-helper-textarea');
}
