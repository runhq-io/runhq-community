/**
 * How absolute paths on this server read when a coder's words leave the
 * workspace (liveTranscriptMirror): one lexer, one rule per known prefix.
 *
 *   - the job's worktree  → relative to it (`src/app.ts`; the root itself `.`);
 *   - the data directory  → what the file is: a ticket attachment the task
 *     brief materialized (`<dataDir>/todo/uploads/mat-<id>-<ts>.pdf`) reads as
 *     `attachment <its own name>`, anything else as its file name.
 *
 * A path is a token: a known prefix that starts a token (not preceded by a
 * path character) and is followed by `/`, the end of the text, or a token
 * terminator; it runs to the next terminator (whitespace, a quote, shell or
 * markup punctuation). The prefixes are fixed, known strings, so this is
 * lexing, not guessing — `/w/job1` never matches inside `/w/job10/x`. Where
 * prefixes nest (a worktree under the data directory), the longer one wins.
 */
import * as path from 'node:path';

/** A known absolute prefix and what a path under it reads as. */
export interface PathPrefix {
  /** Absolute, without a trailing slash. */
  readonly root: string;
  /** What `absolutePath` (the root itself, or a path under it) reads as. */
  describe(absolutePath: string): string;
}

/** Characters that end a path token. */
const TOKEN_END = new Set([' ', '\t', '\n', '\r', '"', "'", '`', '<', '>', '(', ')', '[', ']', '{', '}', ',', ';', '|', '&']);
/** Characters a path is made of: one of these right before a prefix means it is not where the token starts. */
const PATH_CHAR = /[A-Za-z0-9._~/-]/;

function normalizedRoot(dir: string): string {
  return path.resolve(dir).replace(/\/+$/, '') || '/';
}

/** The job's worktree: paths inside it read relative to it. */
export function worktreePrefix(cwd: string): PathPrefix {
  const root = normalizedRoot(cwd);
  return {
    root,
    describe: (absolutePath) => (absolutePath === root ? '.' : absolutePath.slice(root.length + 1)),
  };
}

/** The server's data directory: an attachment by its own name, anything else by its file name. */
export function serverDataPrefix(
  dataDir: string,
  /** A materialized upload's local file name → the attachment's original name, when on record. */
  originalNameOfUpload: (localFilename: string) => string | null,
): PathPrefix {
  const root = normalizedRoot(dataDir);
  const uploads = `${root}/todo/uploads/`;
  return {
    root,
    describe(absolutePath) {
      if (absolutePath.startsWith(uploads)) {
        const local = absolutePath.slice(uploads.length);
        if (local && !local.includes('/')) {
          const original = originalNameOfUpload(local)?.trim();
          return `attachment ${original || local}`;
        }
      }
      return path.basename(absolutePath) || 'server data';
    },
  };
}

/** Where `prefix` next starts a path token in `text`, at or after `from`; -1 when nowhere. */
function nextTokenAt(text: string, prefix: PathPrefix, from: number): number {
  for (let at = text.indexOf(prefix.root, from); at !== -1; at = text.indexOf(prefix.root, at + 1)) {
    const before = at > 0 ? text[at - 1] : '';
    const after = text[at + prefix.root.length];
    const startsToken = !before || !PATH_CHAR.test(before);
    const endsPrefix = after === undefined || after === '/' || TOKEN_END.has(after);
    if (startsToken && endsPrefix) return at;
  }
  return -1;
}

/** `text` with every path under one of `prefixes` replaced by what it reads as. */
export function rewritePaths(text: string, prefixes: readonly PathPrefix[]): string {
  // Longest first: at one position, a nested prefix (a worktree under the data dir) wins.
  const ordered = [...prefixes].sort((a, b) => b.root.length - a.root.length);
  let out = '';
  let from = 0;
  for (;;) {
    let best: { at: number; prefix: PathPrefix } | null = null;
    for (const prefix of ordered) {
      const at = nextTokenAt(text, prefix, from);
      if (at !== -1 && (!best || at < best.at)) best = { at, prefix };
    }
    if (!best) break;
    let end = best.at + best.prefix.root.length;
    while (end < text.length && !TOKEN_END.has(text[end])) end++;
    out += text.slice(from, best.at) + best.prefix.describe(text.slice(best.at, end));
    from = end;
  }
  return out + text.slice(from);
}
