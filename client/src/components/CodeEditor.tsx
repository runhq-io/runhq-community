import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { EditorState, Compartment, Annotation, type Extension } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { search, searchKeymap, openSearchPanel, gotoLine, highlightSelectionMatches } from '@codemirror/search';
import { codeHighlightStyle, paletteColor } from './codeEditor/highlightStyle';
import { languageForFilename } from './codeEditor/languageForFilename';

export interface CodeEditorProps {
  /** Current document text (controlled). */
  value: string;
  /** Called with the new text whenever the user edits the document. */
  onChange: (value: string) => void;
  /** Filename of the open file — drives syntax highlighting language. */
  filename?: string | null;
  /** Invoked on Ctrl/Cmd+S. */
  onSave?: () => void;
  /** When true the editor is not editable (e.g. read-only previews). */
  readOnly?: boolean;
  /** When true long lines soft-wrap instead of scrolling horizontally. */
  wrap?: boolean;
  /** Extra classes for the wrapping element. */
  className?: string;
}

/**
 * Imperative handle for driving editor commands from a parent toolbar. The
 * EditorView stays encapsulated here; parents trigger behaviour through these
 * methods rather than reaching into CodeMirror internals.
 */
export interface CodeEditorHandle {
  /** Open (and focus) the find/replace panel. */
  openSearch(): void;
  /** Open the go-to-line prompt. */
  gotoLine(): void;
  /**
   * Scroll a 1-based line into view and put the cursor on it. Distinct from
   * {@link gotoLine}, which asks the USER for a line — this is for jumping to a
   * line the app already knows, e.g. a search result.
   *
   * `columns` (0-based, end-exclusive, within the line) selects the matched
   * text rather than just parking the cursor at the start of the line — what
   * clicking a search result is expected to do.
   */
  revealLine(line: number, columns?: { from: number; to: number }): void;
  /** The current selection, empty when nothing is selected. Seeds a search box. */
  selectedText(): string;
}

// Marks transactions that originate from an external `value` prop change so the
// update listener can distinguish them from genuine user edits and avoid echoing
// onChange back to the parent (which already holds that value).
const ExternalSync = Annotation.define<boolean>();

const c = paletteColor;

// Self-contained editor theme, drawn entirely from the app palette's CSS
// variables, so it follows Dark / Daylight / Sand with no rebuild. We
// deliberately do NOT use @codemirror's `oneDark` bundle — that ships an
// opaque grey chrome (#282c34) whose stylesheet is injected after first
// paint, which flashes a grey overlay over the content. This theme is the
// sole owner of the editor chrome (no competing stylesheet), so it can set a
// solid background with no flash; the code surface is the theme's bar step
// (slate-950), a shade off the file viewer's page around it.
const editorTheme = EditorView.theme({
  '&': { height: '100%', fontSize: '12px', backgroundColor: c('slate', 950), color: c('slate', 300) },
  '.cm-scroller': {
    fontFamily:
      "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
    overflow: 'auto',
  },
  '.cm-content': { caretColor: c('blue', 300) },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: c('blue', 300) },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: c('blue', 300, 0.25),
  },
  '.cm-gutters': { backgroundColor: c('slate', 950), color: c('slate', 500), border: 'none' },
  '.cm-activeLine': { backgroundColor: c('slate', 400, 0.07) },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: c('slate', 300) },
  '.cm-selectionMatch': { backgroundColor: c('slate', 400, 0.18) },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: c('blue', 300, 0.22), outline: 'none' },
  '&.cm-focused': { outline: 'none' },
  '.cm-searchMatch': { backgroundColor: c('blue', 300, 0.22) },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: c('amber', 300, 0.45) },
  '.cm-foldPlaceholder': { backgroundColor: c('slate', 800), color: c('slate', 400), border: 'none' },
  '.cm-tooltip': { backgroundColor: c('slate', 800), color: c('slate', 200), border: `1px solid ${c('slate', 700)}` },
  // The find/replace and go-to-line panels, in the editor's own chrome
  // instead of CodeMirror's default form controls.
  '.cm-panels': { backgroundColor: c('slate', 900), color: c('slate', 300), borderColor: c('slate', 700) },
  '.cm-panels.cm-panels-top': { borderBottom: `1px solid ${c('slate', 700)}` },
  '.cm-panel.cm-search, .cm-panel.cm-gotoLine': { padding: '6px 8px', fontSize: '12px' },
  '.cm-panel.cm-search label, .cm-panel.cm-gotoLine label': { fontSize: '12px', color: c('slate', 400) },
  '.cm-panel input[type=text], .cm-textfield': {
    backgroundColor: c('slate', 950),
    color: c('slate', 200),
    border: `1px solid ${c('slate', 600)}`,
    borderRadius: '6px',
    padding: '2px 6px',
    fontSize: '12px',
  },
  '.cm-panel input[type=text]:focus, .cm-textfield:focus': { outline: 'none', borderColor: c('blue', 300) },
  '.cm-panel button, .cm-button': {
    backgroundColor: c('slate', 800),
    backgroundImage: 'none',
    color: c('slate', 200),
    border: `1px solid ${c('slate', 600)}`,
    borderRadius: '6px',
    padding: '2px 8px',
    cursor: 'pointer',
  },
  '.cm-panel button:hover, .cm-button:hover': { backgroundColor: c('slate', 700) },
  '.cm-panel.cm-search label input[type=checkbox]': { accentColor: c('blue', 300) },
  '.cm-panel .cm-button[name=close], .cm-panel button[name=close]': { color: c('slate', 400) },
});


/**
 * Static, always-on editor extensions. Built once. Language and read-only state
 * live in compartments so they can be reconfigured without recreating the view.
 */
function baseExtensions(): Extension[] {
  return [
    lineNumbers(),
    foldGutter(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    highlightSelectionMatches(),
    // Find/replace panel docked at the top of the editor (default config also
    // surfaces the replace fields and case/regex/whole-word toggles).
    search({ top: true }),
    history(),
    indentOnInput(),
    bracketMatching(),
    // Token colours from the palette — see codeHighlightStyle.
    syntaxHighlighting(codeHighlightStyle),
    keymap.of([
      ...defaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
      ...foldKeymap,
      indentWithTab,
    ]),
    editorTheme,
  ];
}

/**
 * CodeMirror 6 backed code editor. Controlled component with the same surface
 * as the plain <textarea> it replaces (value/onChange + Ctrl+S save).
 *
 * The EditorView is created once on mount; prop changes are applied via
 * transactions and compartment reconfiguration to preserve cursor/scroll/undo
 * state across re-renders.
 */
const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(
  { value, onChange, filename, onSave, readOnly = false, wrap = false, className },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartment = useRef(new Compartment());
  const readOnlyCompartment = useRef(new Compartment());
  const wrapCompartment = useRef(new Compartment());

  // Expose imperative editor commands to a parent toolbar.
  useImperativeHandle(ref, () => ({
    openSearch() {
      const view = viewRef.current;
      if (!view) return;
      openSearchPanel(view);
    },
    gotoLine() {
      const view = viewRef.current;
      if (!view) return;
      view.focus();
      gotoLine(view);
    },
    revealLine(line: number, columns?: { from: number; to: number }) {
      const view = viewRef.current;
      if (!view) return;
      // Clamp: the document may have changed since whatever produced the line
      // number (a search result is a snapshot of the file as it was scanned).
      const target = Math.min(Math.max(Math.trunc(line), 1), view.state.doc.lines);
      const docLine = view.state.doc.line(target);
      // Same reason the line is clamped: the columns describe the line as it
      // was when scanned, and selecting past its end throws.
      const column = (n: number) => docLine.from + Math.min(Math.max(n, 0), docLine.length);
      const anchor = columns ? column(columns.from) : docLine.from;
      const head = columns ? column(columns.to) : anchor;
      view.dispatch({
        selection: { anchor, head },
        effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
      });
      view.focus();
    },
    selectedText() {
      const view = viewRef.current;
      if (!view) return '';
      const { from, to } = view.state.selection.main;
      // One line's worth at most: a whole-file selection is not a search query,
      // and neither is a multi-line one.
      if (from === to || to - from > 200) return '';
      const text = view.state.sliceDoc(from, to);
      return text.includes('\n') ? '' : text;
    },
  }), []);

  // Latest callbacks held in refs so the keymap/update-listener always invoke
  // the current props without needing to rebuild the editor view.
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;

  // Create the editor once.
  useEffect(() => {
    if (!hostRef.current) return;

    const saveKeymap = keymap.of([
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          onSaveRef.current?.();
          return true;
        },
      },
    ]);

    const updateListener = EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      // Ignore programmatic syncs from the value prop; only report user edits.
      if (update.transactions.some((tr) => tr.annotation(ExternalSync))) return;
      onChangeRef.current(update.state.doc.toString());
    });

    const state = EditorState.create({
      doc: value,
      extensions: [
        saveKeymap, // before defaultKeymap so Mod-s is ours
        ...baseExtensions(),
        languageCompartment.current.of(languageForFilename(filename) ?? []),
        readOnlyCompartment.current.of([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        wrapCompartment.current.of(wrap ? EditorView.lineWrapping : []),
        updateListener,
      ],
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Intentionally run once: subsequent prop changes are handled by the effects
    // below via transactions/compartments to keep editor state intact.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external value changes (e.g. a different file opened) without clobbering
  // the document when the change originated from user typing.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (value !== current) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        annotations: ExternalSync.of(true),
      });
    }
  }, [value]);

  // Reconfigure language when the open file changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: languageCompartment.current.reconfigure(languageForFilename(filename) ?? []),
    });
  }, [filename]);

  // Reconfigure read-only state on toggle.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartment.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  // Reconfigure soft-wrap on toggle.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.current.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  }, [wrap]);

  return <div ref={hostRef} className={className} />;
});

export default CodeEditor;
