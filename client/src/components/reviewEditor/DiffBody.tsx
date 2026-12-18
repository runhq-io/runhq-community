/**
 * DiffBody — the review editor's code surface for ONE file, in either the
 * unified or the side-by-side layout.
 *
 * It renders the same parsed model, with the same One Dark token colours, as
 * the GitHub-style `DiffView` next door — the two surfaces share
 * `parsePatch`/`highlightDiff` precisely so they can never disagree about what
 * the diff says. What it adds is what a line-level diff can't show: paired
 * before/after rows and intra-line word marks.
 *
 * Scroll targeting (jump to hunk N, jump to the line an audit finding is on) is
 * imperative through {@link DiffBodyHandle} rather than prop-driven, so
 * re-targeting the SAME hunk twice still scrolls.
 */
import React, { forwardRef, useCallback, useImperativeHandle, useMemo, useRef } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { PrAuditIssue } from '@runhq/server-protocol';
import type { DiffFile, DiffLine } from '../diff/parsePatch';
import { highlightDiffFile, type CodeSpan } from '../diff/highlightDiff';
import { splitFileRows } from './splitRows';
import { wordSpansByLine, type WordSpan } from './wordDiff';
import { mergeSpans } from './mergeSpans';

export type DiffLayout = 'unified' | 'split';

export interface DiffBodyHandle {
  /** Scroll the n-th hunk of this file to the top of the viewport. */
  scrollToHunk(index: number): void;
  /** Scroll to a new-side line number (an audit finding's anchor). */
  scrollToLine(newNo: number): void;
}

// Tints match DiffView so the two review surfaces read as one product. The
// word-level tint is deliberately stronger: it is the signal that survives when
// two rows look identical at a glance.
const ROW_BG: Record<DiffLine['type'], string> = {
  add: 'bg-emerald-500/15',
  del: 'bg-rose-500/15',
  context: '',
};
const GUTTER_BG: Record<DiffLine['type'], string> = {
  add: 'bg-emerald-500/25 text-emerald-200/70',
  del: 'bg-rose-500/25 text-rose-200/70',
  context: 'text-slate-600',
};
const WORD_BG: Record<DiffLine['type'], string> = {
  add: 'bg-emerald-400/35',
  del: 'bg-rose-400/35',
  context: '',
};
const SIGN: Record<DiffLine['type'], string> = { add: '+', del: '−', context: ' ' };
const SIGN_COLOR: Record<DiffLine['type'], string> = {
  add: 'text-emerald-400',
  del: 'text-rose-400',
  context: 'text-slate-600',
};
const SEVERITY_COLOR: Record<PrAuditIssue['severity'], string> = {
  critical: 'text-red-400',
  major: 'text-amber-400',
  minor: 'text-slate-400',
};

/** One line's text, carrying both syntax colour and word-level change marks. */
const LineText: React.FC<{
  line: DiffLine;
  codeSpans: CodeSpan[] | undefined;
  wordSpans: WordSpan[] | undefined;
}> = ({ line, codeSpans, wordSpans }) => {
  const spans = mergeSpans(line.content, codeSpans, wordSpans);
  return (
    <>
      {spans.map((s, i) =>
        s.changed ? (
          <span key={i} className={`${WORD_BG[line.type]} rounded-[2px]`} style={s.color ? { color: s.color } : undefined}>
            {s.text}
          </span>
        ) : s.color ? (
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

const Gutter: React.FC<{ n: number | null; type: DiffLine['type'] | null }> = ({ n, type }) => (
  <td
    className={`select-none text-right align-top px-2 w-[1%] whitespace-nowrap text-[11px] border-r border-slate-800 ${
      type ? GUTTER_BG[type] : 'bg-slate-900/40'
    }`}
  >
    {n ?? ''}
  </td>
);

/** An audit finding, VS Code "problem" styling. */
const IssueCard: React.FC<{ issue: PrAuditIssue }> = ({ issue }) => (
  <div className="border-l-2 border-amber-500/50 bg-amber-500/5 px-3 py-2 my-0.5">
    <div className="flex items-center gap-1.5">
      <AlertTriangle aria-hidden="true" className={`w-3 h-3 shrink-0 ${SEVERITY_COLOR[issue.severity]}`} />
      <span className={`text-[10px] uppercase tracking-wide ${SEVERITY_COLOR[issue.severity]}`}>
        {issue.severity}
      </span>
      <span className="text-[12px] text-slate-100">{issue.title}</span>
    </div>
    <p className="mt-0.5 text-[11px] text-slate-400 whitespace-pre-wrap font-sans">{issue.detail}</p>
  </div>
);

/** The same card as a full-width row inside the diff table. */
const IssueRow: React.FC<{ issue: PrAuditIssue; colSpan: number }> = ({ issue, colSpan }) => (
  <tr>
    <td colSpan={colSpan} className="p-0">
      <IssueCard issue={issue} />
    </td>
  </tr>
);

interface DiffBodyProps {
  file: DiffFile;
  layout: DiffLayout;
  /** Audit findings anchored to this file, keyed by new-side line number. */
  issuesByLine: Map<number, PrAuditIssue[]>;
  /** Findings that matched the file but no specific line. */
  fileIssues: PrAuditIssue[];
}

export const DiffBody = forwardRef<DiffBodyHandle, DiffBodyProps>(function DiffBody(
  { file, layout, issuesByLine, fileIssues },
  ref,
) {
  const hunkEls = useRef(new Map<number, HTMLTableRowElement>());
  const lineEls = useRef(new Map<number, HTMLTableRowElement>());

  // One parse per file for syntax, one alignment pass for pairing, one word
  // diff over the pairs — all keyed on the file so switching tabs is cheap.
  const codeSpans = useMemo(() => highlightDiffFile(file), [file]);
  const splitHunks = useMemo(() => splitFileRows(file), [file]);
  const wordSpans = useMemo(() => wordSpansByLine(splitHunks), [splitHunks]);

  const scrollTo = useCallback((el: HTMLElement | undefined) => {
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      scrollToHunk(index: number) {
        scrollTo(hunkEls.current.get(index));
      },
      scrollToLine(newNo: number) {
        scrollTo(lineEls.current.get(newNo));
      },
    }),
    [scrollTo],
  );

  // Register/unregister, matching DiffDetail's `registerBlock` pattern: the
  // callback identity changes each render, so React detaches with null (delete)
  // before attaching the new element (set). Rows that unmount when a different
  // file is opened therefore drop out on their own — no stale scroll targets.
  const registerHunk = (i: number) => (el: HTMLTableRowElement | null) => {
    if (el) hunkEls.current.set(i, el);
    else hunkEls.current.delete(i);
  };
  const registerLine = (newNo: number | null) => (el: HTMLTableRowElement | null) => {
    if (newNo == null) return;
    if (el) lineEls.current.set(newNo, el);
    else lineEls.current.delete(newNo);
  };

  if (file.isBinary) {
    return (
      <div className="flex-1 flex items-center justify-center text-[12px] text-slate-500">
        Binary file — not shown.
      </div>
    );
  }
  if (file.hunks.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center text-[12px] text-slate-500">
        No content changes in this file.
      </div>
    );
  }

  const colSpan = layout === 'split' ? 4 : 3;

  /** Findings anchored to `newNo`, as rows under the line they refer to. */
  const issueRows = (newNo: number | null | undefined) =>
    newNo == null
      ? null
      : issuesByLine
          .get(newNo)
          ?.map((issue, ii) => <IssueRow key={`i-${ii}`} issue={issue} colSpan={colSpan} />);

  const hunkHeader = (header: string, hi: number) => (
    <tr ref={registerHunk(hi)} className="bg-slate-800/40 text-slate-500 scroll-mt-2">
      <td colSpan={colSpan} className="px-3 py-0.5 whitespace-pre select-none">
        {header}
      </td>
    </tr>
  );

  /** One side of a side-by-side row; `null` renders the empty filler cell. */
  const sideCell = (line: DiffLine | null) => (
    <td
      className={`align-top pl-2 pr-3 whitespace-pre-wrap break-all w-1/2 text-slate-300 ${
        line ? ROW_BG[line.type] : 'bg-slate-900/30'
      }`}
    >
      {line && (
        <LineText line={line} codeSpans={codeSpans?.get(line)} wordSpans={wordSpans.get(line)} />
      )}
    </td>
  );

  return (
    <div className="flex-1 min-h-0 overflow-auto bg-slate-950">
      {fileIssues.length > 0 && (
        <div className="px-2 pt-2 space-y-1">
          {fileIssues.map((issue, i) => (
            <IssueCard key={`fi-${i}`} issue={issue} />
          ))}
        </div>
      )}
      <table className="w-full border-collapse font-mono text-[12px] leading-5">
        <tbody>
          {layout === 'split'
            ? splitHunks.map((hunk, hi) => (
                <React.Fragment key={hi}>
                  {hunkHeader(hunk.header, hi)}
                  {hunk.rows.map((row, ri) => (
                    <React.Fragment key={ri}>
                      <tr ref={registerLine(row.right?.newNo ?? null)}>
                        <Gutter n={row.left?.oldNo ?? null} type={row.left?.type ?? null} />
                        {sideCell(row.left)}
                        <Gutter n={row.right?.newNo ?? null} type={row.right?.type ?? null} />
                        {sideCell(row.right)}
                      </tr>
                      {issueRows(row.right?.newNo)}
                    </React.Fragment>
                  ))}
                </React.Fragment>
              ))
            : file.hunks.map((hunk, hi) => (
                <React.Fragment key={hi}>
                  {hunkHeader(hunk.header, hi)}
                  {hunk.lines.map((line, li) => (
                    <React.Fragment key={li}>
                      <tr ref={registerLine(line.newNo)} className={ROW_BG[line.type]}>
                        <Gutter n={line.oldNo} type={line.type} />
                        <Gutter n={line.newNo} type={line.type} />
                        <td className="align-top pl-2 pr-3 whitespace-pre text-slate-300">
                          <span className={`select-none ${SIGN_COLOR[line.type]}`}>{SIGN[line.type]}</span>
                          <LineText
                            line={line}
                            codeSpans={codeSpans?.get(line)}
                            wordSpans={wordSpans.get(line)}
                          />
                        </td>
                      </tr>
                      {issueRows(line.newNo)}
                    </React.Fragment>
                  ))}
                </React.Fragment>
              ))}
        </tbody>
      </table>
    </div>
  );
});

export default DiffBody;
