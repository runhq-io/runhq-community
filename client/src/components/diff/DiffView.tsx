import React, { useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, FileDiff } from 'lucide-react';
import type { DiffFile, DiffLine } from './parsePatch';
import { highlightDiffFile, type CodeSpan } from './highlightDiff';
import type { PrAuditIssue } from '@runhq/server-protocol';
import type { AnchoredIssue } from './auditAnchoring';

/** Stable empty default so callers without audit data don't churn FileBlock memos. */
const EMPTY_ANCHORED: AnchoredIssue[] = [];

/** Path shown in the file header: `old → new` for renames, else the live path. */
function displayPath(f: DiffFile): string {
  if (f.status === 'renamed' && f.oldPath !== f.newPath) return `${f.oldPath} → ${f.newPath}`;
  return f.status === 'deleted' ? f.oldPath : f.newPath;
}

const STATUS_TAG: Record<DiffFile['status'], string | null> = {
  added: 'added',
  deleted: 'deleted',
  renamed: 'renamed',
  modified: null,
};

// GitHub-style add/del emphasis: tinted code row, deeper-tinted number
// gutters, colored sign. Tints sit on the near-black editor surface below.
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
const SIGN: Record<DiffLine['type'], string> = { add: '+', del: '−', context: ' ' };
const SIGN_COLOR: Record<DiffLine['type'], string> = {
  add: 'text-emerald-400',
  del: 'text-rose-400',
  context: 'text-slate-600',
};

const Gutter: React.FC<{ n: number | null; type: DiffLine['type'] }> = ({ n, type }) => (
  <td
    className={`select-none text-right align-top px-2 w-[1%] whitespace-nowrap text-[11px] border-r border-slate-800 ${GUTTER_BG[type]}`}
  >
    {n ?? ''}
  </td>
);

/**
 * One Dark token spans for a line (see highlightDiff). Falls back to the raw
 * content when the file's language is unknown or a line has no span data.
 */
const LineContent: React.FC<{ line: DiffLine; spans: Map<DiffLine, CodeSpan[]> | null }> = ({
  line,
  spans,
}) => {
  const lineSpans = spans?.get(line);
  if (!lineSpans?.length) return <>{line.content}</>;
  return (
    <>
      {lineSpans.map((s, i) =>
        s.color ? (
          <span key={i} style={{ color: s.color }}>
            {s.text}
          </span>
        ) : (
          s.text
        ),
      )}
    </>
  );
};

const SEVERITY_DOT: Record<PrAuditIssue['severity'], string> = {
  critical: 'text-red-400',
  major: 'text-amber-400',
  minor: 'text-slate-400',
};

/** A single audit finding rendered as a full-width row inside the diff table. */
const AnnotationCard: React.FC<{ issue: PrAuditIssue }> = ({ issue }) => (
  <div className="border-l-2 border-amber-500/50 bg-amber-500/5 px-3 py-2 my-0.5 rounded-sm">
    <div className="flex items-center gap-1.5">
      <AlertTriangle aria-hidden="true" className={`w-3 h-3 shrink-0 ${SEVERITY_DOT[issue.severity]}`} />
      <span className={`text-[10px] uppercase tracking-wide ${SEVERITY_DOT[issue.severity]}`}>{issue.severity}</span>
      <span className="text-[12px] text-slate-100">{issue.title}</span>
    </div>
    <p className="mt-0.5 text-[11px] text-slate-400 whitespace-pre-wrap font-sans">{issue.detail}</p>
  </div>
);

/** Annotation row spanning the diff table's three columns. */
const AnnotationRow: React.FC<{ issue: PrAuditIssue }> = ({ issue }) => (
  <tr>
    <td colSpan={3} className="p-0">
      <AnnotationCard issue={issue} />
    </td>
  </tr>
);

const FileBlock: React.FC<{
  file: DiffFile;
  fileIndex: number;
  anchored: AnchoredIssue[];
  /** Lets the parent scroll this block into view from the file explorer. */
  blockRef?: (el: HTMLDivElement | null) => void;
}> = ({ file, fileIndex, anchored, blockRef }) => {
  const [open, setOpen] = useState(true);
  const tag = STATUS_TAG[file.status];
  // One Dark spans for this file's lines — parsed once per side (see
  // highlightDiff); null means "no known language, render plain".
  const spans = useMemo(() => highlightDiffFile(file), [file]);

  // Split this file's anchored issues into per-new-line annotations and
  // file-level banners (line === null but file matched the diff).
  const mine = useMemo(
    () => anchored.filter((a) => a.fileIndex === fileIndex),
    [anchored, fileIndex],
  );
  const inlineByLine = useMemo(() => {
    const m = new Map<number, PrAuditIssue[]>();
    for (const a of mine) {
      if (a.placement === 'inline' && a.line != null) {
        const list = m.get(a.line) ?? [];
        list.push(a.issue);
        m.set(a.line, list);
      }
    }
    return m;
  }, [mine]);
  const banners = useMemo(
    () => mine.filter((a) => a.placement === 'banner').map((a) => a.issue),
    [mine],
  );

  // No `overflow-hidden` on this wrapper — it would become the sticky
  // containing context and break the GitHub-style pinned header below.
  // Rounding is applied to the header/body edges instead.
  return (
    <div ref={blockRef} className="border border-slate-800 rounded-md bg-slate-900/40 scroll-mt-3">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={`sticky top-0 z-10 w-full flex items-center gap-2 px-3 py-2 bg-slate-800 hover:bg-slate-700/80 text-left rounded-t-md ${
          open ? 'border-b border-slate-700/60' : 'rounded-b-md'
        }`}
      >
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0 text-slate-500" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0 text-slate-500" />
        )}
        <FileDiff className="w-3.5 h-3.5 shrink-0 text-slate-500" />
        <span className="font-mono text-[12px] text-slate-200 truncate flex-1 min-w-0">
          {displayPath(file)}
        </span>
        {tag && (
          <span className="shrink-0 text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border border-slate-700 text-slate-400">
            {tag}
          </span>
        )}
        <span className="shrink-0 text-[11px] font-mono text-emerald-400">+{file.added}</span>
        <span className="shrink-0 text-[11px] font-mono text-rose-400">−{file.deleted}</span>
      </button>

      {open &&
        (file.isBinary ? (
          <div className="px-3 py-3 text-[12px] text-slate-500">Binary file not shown.</div>
        ) : file.hunks.length === 0 ? (
          <div className="px-3 py-3 text-[12px] text-slate-500">No content changes.</div>
        ) : (
          // Near-black surface matching the Files editor (slate-950), so the
          // One Dark token colors and add/del tints read the same in both.
          <>
            {banners.length > 0 && (
              <div className="px-2 pt-2 space-y-1 bg-slate-950">
                {banners.map((issue, bi) => (
                  <AnnotationCard key={`b-${bi}`} issue={issue} />
                ))}
              </div>
            )}
            <table className="w-full border-collapse font-mono text-[12px] leading-5 bg-slate-950 rounded-b-md">
              <tbody>
                {file.hunks.map((hunk, hi) => (
                  <React.Fragment key={hi}>
                    <tr className="bg-slate-800/40 text-slate-500">
                      <td colSpan={3} className="px-3 py-0.5 whitespace-pre select-none">
                        {hunk.header}
                      </td>
                    </tr>
                    {hunk.lines.map((line, li) => (
                      <React.Fragment key={li}>
                        <tr className={ROW_BG[line.type]}>
                          <Gutter n={line.oldNo} type={line.type} />
                          <Gutter n={line.newNo} type={line.type} />
                          <td className="align-top pl-2 pr-3 whitespace-pre text-slate-300">
                            <span className={`select-none ${SIGN_COLOR[line.type]}`}>{SIGN[line.type]}</span>
                            <LineContent line={line} spans={spans} />
                          </td>
                        </tr>
                        {line.newNo != null &&
                          inlineByLine.get(line.newNo)?.map((issue, ai) => (
                            <AnnotationRow key={`a-${ai}`} issue={issue} />
                          ))}
                      </React.Fragment>
                    ))}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </>
        ))}
    </div>
  );
};

/**
 * DiffView — presentational GitHub-style unified diff. Renders a structured
 * model (from `parsePatch`); does no fetching, so it serves both the commit
 * detail and the consolidated PR detail unchanged. File headers stick to the
 * top of the scroll container while their block is in view (GitHub parity),
 * and `registerBlock` exposes each block element so a file explorer can
 * scroll-target individual files.
 */
export const DiffView: React.FC<{
  files: DiffFile[];
  /** Audit findings already anchored to these files (see auditAnchoring). */
  anchored?: AnchoredIssue[];
  registerBlock?: (index: number, el: HTMLDivElement | null) => void;
}> = ({ files, anchored = EMPTY_ANCHORED, registerBlock }) => {
  if (files.length === 0) {
    return <div className="px-4 py-6 text-[13px] text-slate-500">No file changes.</div>;
  }
  return (
    <div className="flex flex-col gap-3 p-3">
      {files.map((f, i) => (
        <FileBlock
          key={`${f.newPath}-${i}`}
          file={f}
          fileIndex={i}
          anchored={anchored}
          blockRef={registerBlock ? (el) => registerBlock(i, el) : undefined}
        />
      ))}
    </div>
  );
};

export default DiffView;
