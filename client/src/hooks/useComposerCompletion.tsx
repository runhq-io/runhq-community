import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { FileText, Folder } from 'lucide-react';
import {
  applyCompletion,
  commandInsertion,
  commandTag,
  completesNothing,
  composerTriggerAt,
  fileInsertion,
  fuzzyScore,
  rankCommands,
  type ComposerCommand,
  type ComposerTrigger,
} from '@runhq/ui';
import { completionOptionId, highlightMatches, type CompletionRow } from '../components/chat/ComposerCompletionMenu';

export interface ComposerCompletionSources {
  instanceId: string;
  /** The composer takes input at all. */
  enabled: boolean;
  /** Commands the chat answers itself; offered whatever the coder lists. */
  localCommands: readonly ComposerCommand[];
  /** Ask the coder for its own commands (`claudeCode.commands`). */
  coderCommands: boolean;
  /** `@` completes paths from the coder's file index (`claudeCode.fileSuggestions`). */
  files: boolean;
}

export interface ComposerCompletionMenuProps {
  id: string;
  ariaLabel: string;
  rows: CompletionRow[];
  activeIndex: number;
  empty: string | null;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
}

export interface ComposerCompletion {
  /** Call first from the textarea's keydown; true when the menu took the key. */
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** Props for `ComposerCompletionMenu` while a menu is open; null otherwise. */
  menu: ComposerCompletionMenuProps | null;
  /** The combobox attributes the textarea carries. */
  inputProps: {
    'aria-autocomplete': 'list';
    'aria-expanded': boolean;
    'aria-controls'?: string;
    'aria-activedescendant'?: string;
  };
}

/** What moves the caret without changing the text. */
const CARET_EVENTS = ['focus', 'keyup', 'click', 'select'] as const;

/** Folders whose index a warm-up has already been asked for, per conversation. */
const warmed = new Set<string>();

interface Pick {
  inserted: string;
}

/**
 * The composer's `/` command menu and `@` file menu (see
 * `composerCompletion` for what triggers them and what a pick inserts).
 *
 * The menu follows the caret: it is open while the caret is in a `/` or `@`
 * word of a focused composer, and closes when the caret leaves it, the
 * composer loses focus, or Esc dismisses that word. Keys while open: ↑/↓
 * move, Enter or Tab inserts, Esc closes — Enter on a command already typed
 * in full sends, as in the terminal.
 *
 * `setValue` is the composer's own edit path, so a pick is an edit like any
 * other (dictation, drafts and history all see it).
 */
export function useComposerCompletion(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  setValue: (value: string) => void,
  sources: ComposerCompletionSources,
): ComposerCompletion {
  const { instanceId, enabled, localCommands, coderCommands, files } = sources;
  const listId = useId();
  const api = window.server?.claudeCode;

  // --- where the caret is (null: the composer is not focused, or text is selected)
  const [caret, setCaret] = useState<number | null>(null);
  const sync = useCallback(() => {
    const el = ref.current;
    if (!el || document.activeElement !== el || el.selectionStart !== el.selectionEnd) setCaret(null);
    else setCaret(el.selectionStart);
  }, [ref]);
  const attached = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === attached.current) return;
    attached.current = el;
    if (!el) return;
    const onSelection = () => { if (document.activeElement === el) sync(); };
    const onBlur = () => setCaret(null);
    // Never `input`: state set in a listener on the field itself is flushed
    // before React's own onChange runs, which then re-renders the controlled
    // field with the old text and reads that back — every keystroke lost.
    // Typing reaches the caret through the value effect below instead.
    for (const type of CARET_EVENTS) el.addEventListener(type, sync);
    el.addEventListener('blur', onBlur);
    document.addEventListener('selectionchange', onSelection);
    sync();
    return () => {
      for (const type of CARET_EVENTS) el.removeEventListener(type, sync);
      el.removeEventListener('blur', onBlur);
      document.removeEventListener('selectionchange', onSelection);
      attached.current = null;
    };
  });

  /** Where a pick put the caret, applied once its text has rendered. */
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
    sync();
  }, [value, ref, sync]);

  const trigger: ComposerTrigger | null = useMemo(
    () => (enabled && caret !== null ? composerTriggerAt(value, caret, { commands: true, files }) : null),
    [enabled, caret, value, files],
  );

  // Esc closes the menu for the word it was pressed in, until the caret leaves it.
  const [dismissed, setDismissed] = useState<{ kind: string; start: number } | null>(null);
  useEffect(() => {
    if (dismissed && (!trigger || trigger.kind !== dismissed.kind || trigger.start !== dismissed.start)) setDismissed(null);
  }, [trigger, dismissed]);
  const active = trigger && !(dismissed && dismissed.kind === trigger.kind && dismissed.start === trigger.start) ? trigger : null;

  // --- the coder's commands, asked for each time the menu opens (the CLI replaces its list mid-session)
  const [coderList, setCoderList] = useState<ComposerCommand[]>([]);
  const commandMenuOpen = active?.kind === 'command';
  useEffect(() => {
    if (!commandMenuOpen || !coderCommands || !api?.commands) return;
    let live = true;
    void api.commands(instanceId).then((r) => {
      if (live && r.success) setCoderList(r.commands ?? []);
    });
    return () => { live = false; };
  }, [commandMenuOpen, coderCommands, instanceId, api]);

  // --- file suggestions for the query typed; only the newest request's answer lands
  const [fileResult, setFileResult] = useState<{ query: string; paths: string[] } | null>(null);
  const fileQuery = active?.kind === 'file' ? active.query : null;
  useEffect(() => {
    if (fileQuery === null || !files || !api?.fileSuggestions) return;
    let live = true;
    void api.fileSuggestions(instanceId, fileQuery).then((r) => {
      if (live && r.success) setFileResult({ query: fileQuery, paths: r.paths ?? [] });
    });
    return () => { live = false; };
  }, [fileQuery, files, instanceId, api]);
  // The CLI builds its file index on the first request and answers from what is
  // ready meanwhile — nothing, for a typed query. Asking for the folder's top
  // level when the composer is first focused builds it before any `@` is typed.
  const focused = caret !== null;
  useEffect(() => {
    if (!focused || !files || !enabled || !api?.fileSuggestions || warmed.has(instanceId)) return;
    warmed.add(instanceId);
    void api.fileSuggestions(instanceId, '').then((r) => {
      if (r.success) setFileResult((current) => current ?? { query: '', paths: r.paths ?? [] });
      else warmed.delete(instanceId);
    });
  }, [focused, files, enabled, instanceId, api]);

  // --- the rows
  const { rows, picks, empty } = useMemo((): { rows: CompletionRow[]; picks: Pick[]; empty: string | null } => {
    if (!active) return { rows: [], picks: [], empty: null };
    if (active.kind === 'command') {
      const ranked = rankCommands([...localCommands, ...coderList], active.query);
      const grouped = active.query === '';
      return {
        rows: ranked.map(({ command, group, matched }) => ({
          key: command.name,
          label: (
            <>
              {highlightMatches(`/${command.name}`, matched.map((i) => i + 1))}
              {command.argumentHint && <span className="text-slate-500"> {command.argumentHint}</span>}
            </>
          ),
          detail: command.description,
          tag: group === 'skill' ? (commandTag(command) ?? 'skill') : null,
          section: grouped ? (group === 'command' ? 'Commands' : 'Skills') : undefined,
        })),
        picks: ranked.map(({ command }) => ({ inserted: commandInsertion(command.name) })),
        empty: null,
      };
    }
    if (!fileResult) return { rows: [], picks: [], empty: null };
    const paths = fileResult.paths;
    return {
      rows: paths.map((path) => ({
        key: path,
        label: highlightMatches(path, fuzzyScore(path, active.query)?.matched ?? []),
        icon: path.endsWith('/') ? <Folder className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />,
      })),
      picks: paths.map((path) => ({ inserted: fileInsertion(path) })),
      empty: fileResult.query === active.query && paths.length === 0 ? 'No matching files' : null,
    };
  }, [active, localCommands, coderList, fileResult]);

  // The highlight starts on the best match each time what is typed changes.
  const [index, setIndex] = useState(0);
  const triggerKey = active ? `${active.kind}:${active.start}:${active.query}` : '';
  useEffect(() => setIndex(0), [triggerKey]);
  const activeIndex = Math.min(index, Math.max(rows.length - 1, 0));

  const pick = useCallback(
    (i: number) => {
      const chosen = picks[i];
      if (!active || !chosen) return;
      const next = applyCompletion(value, active, chosen.inserted);
      pendingCaret.current = next.caret;
      setValue(next.value);
      ref.current?.focus();
    },
    [picks, active, value, setValue, ref],
  );

  const open = rows.length > 0;
  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!active || (!open && e.key !== 'Escape') || e.nativeEvent.isComposing) return false;
      if (e.altKey || e.ctrlKey || e.metaKey) return false;
      if (e.key === 'Escape') {
        if (!open && empty === null) return false;
        e.preventDefault();
        setDismissed({ kind: active.kind, start: active.start });
        return true;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (e.shiftKey) return false;
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setIndex((activeIndex + step + rows.length) % rows.length);
        return true;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        const chosen = picks[activeIndex];
        // Enter on a word that already is the pick has nothing to complete: send.
        if (e.key === 'Enter' && chosen && completesNothing(active, value, chosen.inserted)) {
          setDismissed({ kind: active.kind, start: active.start });
          return false;
        }
        e.preventDefault();
        pick(activeIndex);
        return true;
      }
      return false;
    },
    [active, open, empty, activeIndex, rows.length, picks, value, pick],
  );

  const shown = open || empty !== null;
  return {
    onKeyDown,
    menu: shown && active
      ? {
          id: listId,
          ariaLabel: active.kind === 'command' ? 'Commands' : 'Files',
          rows,
          activeIndex,
          empty,
          onPick: pick,
          onHover: setIndex,
        }
      : null,
    inputProps: {
      'aria-autocomplete': 'list',
      'aria-expanded': open,
      ...(open ? { 'aria-controls': listId, 'aria-activedescendant': completionOptionId(listId, activeIndex) } : {}),
    },
  };
}
