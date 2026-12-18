/**
 * parsePatch — turn a raw unified diff (the `patch` field of `RepoCommitDiff`,
 * i.e. `git show --format= --no-color <sha>` output) into a structured,
 * render-ready model. Pure and dependency-free; the unified diff format is
 * stable, so a focused state machine beats pulling in a diff library.
 *
 * The parser is anchored to the `diff --git` file boundary: real file content
 * inside a hunk always carries a leading prefix char (space / `+` / `-` / `\`),
 * so a bare `diff --git` at column 0 unambiguously starts a new file — body
 * content that merely *looks* like a diff header can never be mistaken for one.
 */

export type DiffLineType = 'add' | 'del' | 'context';
export type FileStatus = 'added' | 'deleted' | 'renamed' | 'modified';

export interface DiffLine {
  type: DiffLineType;
  /** 1-based line number on the old side, or null for added lines. */
  oldNo: number | null;
  /** 1-based line number on the new side, or null for deleted lines. */
  newNo: number | null;
  /** Line content with its leading +/-/space prefix stripped. */
  content: string;
}

export interface DiffHunk {
  /** The raw `@@ … @@` header (including any trailing section context). */
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  status: FileStatus;
  isBinary: boolean;
  /**
   * The raw `index <old>..<new>[ <mode>]` line, or null when the producer
   * didn't emit one (GitHub's pull-request `files` API returns bare hunks).
   *
   * Those are git's own blob object ids: the only content identity available
   * for a file whose bytes the patch never shows — a binary.
   */
  index: string | null;
  /**
   * A mode change as `<old>-><new>` (e.g. `100644->100755`), or null.
   *
   * Git emits a pure mode change as ONLY `old mode` / `new mode` lines — no
   * index line and no hunks — so without this such a file would carry no
   * content signal at all. Making a file executable is a real, reviewable
   * change; it must be able to invalidate a sign-off.
   */
  modeChange: string | null;
  added: number;
  deleted: number;
  hunks: DiffHunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const FILE_HEADER = /^diff --git a\/(.+) b\/(.+)$/;

function stripPrefix(path: string): string {
  if (path === '/dev/null') return path;
  if (path.startsWith('a/') || path.startsWith('b/')) return path.slice(2);
  return path;
}

/** Parse a multi-file unified diff into structured files. */
export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  if (!patch || !patch.trim()) return files;

  const lines = patch.split('\n');
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  // `old mode` always precedes `new mode` within one file's header.
  let oldMode: string | null = null;

  const closeHunk = () => {
    if (file && hunk) file.hunks.push(hunk);
    hunk = null;
  };

  for (const raw of lines) {
    const fileMatch = raw.match(FILE_HEADER);
    if (fileMatch) {
      closeHunk();
      file = {
        oldPath: fileMatch[1],
        newPath: fileMatch[2],
        status: 'modified',
        isBinary: false,
        index: null,
        modeChange: null,
        added: 0,
        deleted: 0,
        hunks: [],
      };
      files.push(file);
      oldMode = null;
      continue;
    }
    if (!file) continue; // preamble before the first file header

    // --- File-level metadata (only meaningful before/between hunks) ---
    if (!hunk) {
      if (raw.startsWith('new file mode')) { file.status = 'added'; continue; }
      if (raw.startsWith('deleted file mode')) { file.status = 'deleted'; continue; }
      if (raw.startsWith('rename from ')) {
        file.status = 'renamed';
        file.oldPath = raw.slice('rename from '.length);
        continue;
      }
      if (raw.startsWith('rename to ')) {
        file.status = 'renamed';
        file.newPath = raw.slice('rename to '.length);
        continue;
      }
      if (raw.startsWith('Binary files')) { file.isBinary = true; continue; }
      if (raw.startsWith('index ')) { file.index = raw.slice('index '.length).trim(); continue; }
      if (raw.startsWith('old mode ')) {
        oldMode = raw.slice('old mode '.length).trim();
        continue;
      }
      if (raw.startsWith('new mode ')) {
        file.modeChange = `${oldMode ?? '?'}->${raw.slice('new mode '.length).trim()}`;
        continue;
      }
      if (raw.startsWith('--- ')) {
        const p = stripPrefix(raw.slice(4));
        if (p !== '/dev/null') file.oldPath = p;
        continue;
      }
      if (raw.startsWith('+++ ')) {
        const p = stripPrefix(raw.slice(4));
        if (p !== '/dev/null') file.newPath = p;
        continue;
      }
    }

    const hunkMatch = raw.match(HUNK_HEADER);
    if (hunkMatch) {
      closeHunk();
      oldNo = Number(hunkMatch[1]);
      newNo = Number(hunkMatch[2]);
      hunk = { header: raw, lines: [] };
      continue;
    }

    if (!hunk) continue; // metadata lines (index, similarity, mode, …)

    // --- Inside a hunk: classify by leading prefix char ---
    if (raw.startsWith('\\')) continue; // "\ No newline at end of file" — ignore
    const sign = raw[0];
    const content = raw.slice(1);
    if (sign === '+') {
      hunk.lines.push({ type: 'add', oldNo: null, newNo, content });
      newNo++;
      file.added++;
    } else if (sign === '-') {
      hunk.lines.push({ type: 'del', oldNo, newNo: null, content });
      oldNo++;
      file.deleted++;
    } else if (sign === ' ') {
      hunk.lines.push({ type: 'context', oldNo, newNo, content });
      oldNo++;
      newNo++;
    } else {
      // Unknown line at column 0 while in a hunk — the hunk has ended.
      closeHunk();
    }
  }

  closeHunk();
  return files;
}

/** Aggregate file stats for a "N files changed +X −Y" summary line. */
export function diffSummary(files: { added: number | null; deleted: number | null }[]): {
  files: number;
  added: number;
  deleted: number;
} {
  return files.reduce<{ files: number; added: number; deleted: number }>(
    (acc, f) => ({
      files: acc.files + 1,
      added: acc.added + (f.added ?? 0),
      deleted: acc.deleted + (f.deleted ?? 0),
    }),
    { files: 0, added: 0, deleted: 0 },
  );
}
