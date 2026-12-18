import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import { promptHistoryAtDraft, recallNewer, recallOlder, type PromptHistoryCursor } from '@runhq/ui';
import { caretOnFirstRow, caretOnLastRow } from '../lib/textareaCaretRow';

/**
 * ↑ / ↓ in a composer recall earlier messages, as they do in the terminal.
 *
 * Only when the arrow has nowhere else to go: ↑ on the first row of what is
 * typed, ↓ on the last — rows as they wrap on screen, not just lines — with
 * nothing selected and no modifier held. Inside a taller draft the arrows
 * keep moving the caret. A recalled message is
 * shown with the caret at its end, ready to send or amend. Editing it — or
 * anything else that changes the composer, such as a send clearing it — ends
 * browsing, so the next ↑ starts again from the newest.
 *
 * `history` is oldest first (see `promptHistoryOf`); the cursor and the draft
 * it keeps live here, so the composer's own state stays what it shows. While
 * `enabled` is false the arrows are the browser's — for a composer whose text
 * momentarily means something other than a prompt.
 */
export function usePromptHistory(
  ref: RefObject<HTMLTextAreaElement | null>,
  history: string[],
  input: string,
  setInput: (value: string) => void,
  enabled = true,
): { onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean } {
  const cursorRef = useRef<PromptHistoryCursor>(promptHistoryAtDraft);
  /** The text this hook last put in the composer; null when not browsing. */
  const recalledRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (recalledRef.current === null) return;
    if (input !== recalledRef.current) {
      // Changed by something other than a recall: the person is typing (or
      // sent it). That is the new draft, and browsing is over.
      recalledRef.current = null;
      cursorRef.current = promptHistoryAtDraft;
      return;
    }
    const el = ref.current;
    if (el) el.setSelectionRange(input.length, input.length);
  }, [input, ref]);

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!enabled || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return false;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return false;
      const el = e.currentTarget;
      if (el.selectionStart !== el.selectionEnd) return false;
      const value = el.value;
      const recall = e.key === 'ArrowUp'
        ? caretOnFirstRow(el) ? recallOlder(history, cursorRef.current, value) : null
        : caretOnLastRow(el) ? recallNewer(history, cursorRef.current) : null;
      if (!recall) return false;
      e.preventDefault();
      cursorRef.current = recall.cursor;
      recalledRef.current = recall.text;
      setInput(recall.text);
      // The same words are already in the box: nothing re-renders, so the
      // effect above will not run — put the caret at the end here.
      if (recall.text === value) el.setSelectionRange(value.length, value.length);
      return true;
    },
    [enabled, history, setInput],
  );

  return { onKeyDown };
}
