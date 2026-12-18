/**
 * FileView — a whole file, read-only, as an editor shows it.
 *
 * The counterpart to `DiffBody`: no hunks, no old/new sides, just the file at a
 * revision with line numbers and syntax highlighting. This is what "the pull
 * request merged, but I still want to read the final code in main" needs — a
 * diff can never show it, because most of the file never changed.
 *
 * Lines a change touched can be marked in the gutter (`changedLines`), so the
 * same view serves "read this file" and "read this file, and show me what the
 * pull request did to it".
 */
import React, { forwardRef, useCallback, useImperativeHandle, useMemo, useRef } from 'react';
import { highlightSource, type CodeSpan } from '../diff/highlightDiff';

export interface FileViewHandle {
  /** Scroll a 1-based line into view. */
  scrollToLine(line: number): void;
}

interface FileViewProps {
  /** File contents. */
  content: string;
  /** Path — drives syntax highlighting and is shown by the caller. */
  path: string;
  /**
   * 1-based line numbers this file's change touched, marked in the gutter.
   * Empty when the file is simply being read rather than reviewed.
   */
  changedLines?: Set<number>;
}

const EMPTY: Set<number> = new Set();

/** One line's text, coloured by the shared One Dark highlighter. */
const LineText: React.FC<{ text: string; spans: CodeSpan[] | undefined }> = ({ text, spans }) => {
  if (!spans?.length) return <>{text}</>;
  return (
    <>
      {spans.map((s, i) =>
        s.color ? (
          <span key={i} style={{ color: s.color }}>
            {s.text}
          </span>
        ) : (
          <React.Fragment key={i}>{s.text}</React.Fragment>
        ),
      )}
    </>
  );
};

export const FileView = forwardRef<FileViewHandle, FileViewProps>(function FileView(
  { content, path, changedLines = EMPTY },
  ref,
) {
  const lineEls = useRef(new Map<number, HTMLTableRowElement>());

  // One parse per file. Splitting on \n (not \r\n) keeps the line numbering
  // identical to git's, which is what every finding and permalink refers to;
  // a stray \r is stripped for display only.
  const lines = useMemo(() => content.split('\n'), [content]);
  const spans = useMemo(() => highlightSource(content, path), [content, path]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToLine(line: number) {
        lineEls.current.get(line)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      },
    }),
    [],
  );

  const registerLine = useCallback(
    (line: number) => (el: HTMLTableRowElement | null) => {
      if (el) lineEls.current.set(line, el);
      else lineEls.current.delete(line);
    },
    [],
  );

  // A file ending in a newline splits into a trailing '' that is not a line.
  const lastIndex = lines.length - 1;
  const visible = lines[lastIndex] === '' && lines.length > 1 ? lines.slice(0, lastIndex) : lines;

  return (
    <div className="flex-1 min-h-0 overflow-auto bg-slate-950">
      <table className="w-full border-collapse font-mono text-[12px] leading-5">
        <tbody>
          {visible.map((line, i) => {
            const no = i + 1;
            const changed = changedLines.has(no);
            return (
              <tr key={no} ref={registerLine(no)} className={changed ? 'bg-emerald-500/10' : ''}>
                <td
                  className={`select-none text-right align-top px-2 w-[1%] whitespace-nowrap text-[11px] border-r border-slate-800 ${
                    changed ? 'bg-emerald-500/25 text-emerald-200/70' : 'text-slate-600'
                  }`}
                >
                  {no}
                </td>
                <td className="align-top pl-2 pr-3 whitespace-pre text-slate-300">
                  <LineText text={line.replace(/\r$/, '')} spans={spans?.[i]} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
});

export default FileView;
