import type { PrAuditIssue } from '@runhq/server-protocol';
import type { DiffFile } from './parsePatch';

export type IssuePlacement = 'inline' | 'banner' | 'orphan';

export interface AnchoredIssue {
  issue: PrAuditIssue;
  /** Index into the `files` array, or null when the file isn't in the diff. */
  fileIndex: number | null;
  /** New-side line to anchor on, or null for banner/orphan placements. */
  line: number | null;
  placement: IssuePlacement;
}

/** The path a file is addressed by in the diff (new side, or old side when deleted). */
function pathsOf(file: DiffFile): string[] {
  return file.status === 'deleted' ? [file.oldPath] : [file.newPath, file.oldPath];
}

/**
 * Decide, for each audit issue, where it renders against the parsed diff:
 *  - `inline`  — its file is in the diff AND its line maps to a new-side line
 *  - `banner`  — its file is in the diff but the line is missing/out of range
 *  - `orphan`  — its file isn't in the diff (or is null); summary-panel only
 * Nothing is ever dropped.
 */
export function anchorAuditIssues(files: DiffFile[], issues: PrAuditIssue[]): AnchoredIssue[] {
  // Per file: the set of valid new-side line numbers, for O(1) range checks.
  const newLineSets = files.map(
    (f) => new Set(f.hunks.flatMap((h) => h.lines.map((l) => l.newNo).filter((n): n is number => n != null))),
  );
  const indexByPath = new Map<string, number>();
  files.forEach((f, i) => pathsOf(f).forEach((p) => { if (!indexByPath.has(p)) indexByPath.set(p, i); }));

  return issues.map((issue): AnchoredIssue => {
    const fileIndex = issue.file ? indexByPath.get(issue.file) ?? null : null;
    if (fileIndex === null) return { issue, fileIndex: null, line: null, placement: 'orphan' };
    const line = issue.line != null && newLineSets[fileIndex].has(issue.line) ? issue.line : null;
    return line !== null
      ? { issue, fileIndex, line, placement: 'inline' }
      : { issue, fileIndex, line: null, placement: 'banner' };
  });
}
