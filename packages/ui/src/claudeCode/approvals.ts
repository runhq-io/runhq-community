/**
 * What an approval card shows, and the vocabulary of the conversation's
 * past (rewind, fork) — shared by every surface that draws the chat.
 *
 * The server holds the CLI's `can_use_tool` ask and announces it with the
 * call and its context (see the reducer's {@link ClaudeApproval}); this turns
 * that into the card's lines: the subject (the command, the file), a compact
 * diff for an edit, and what "Always allow" would allow, in the CLI's own
 * terms (its `permission_suggestions` — never a rule of ours).
 */
import type { ClaudeApproval } from './reducer';

export type ClaudeApprovalDecision = 'allow' | 'allowAlways' | 'deny';

/** What a rewind puts back. */
export type ClaudeRewindRestore = 'both' | 'conversation' | 'code';

export interface ClaudeRewindCodeOutcome {
  /** Absolute paths of the files the rewind puts back (or would). */
  filesChanged: string[];
  insertions: number;
  deletions: number;
}

export interface ClaudeRewindResult {
  success: boolean;
  /** The code half — what changes (a dry run) or changed. */
  code?: ClaudeRewindCodeOutcome;
  /** The conversation half was (or would be) taken back: the pane opens the conversation again. */
  conversation?: boolean;
  error?: string;
}

/** The call's subject on one line, and how to draw it. */
export interface ApprovalSubject {
  kind: 'command' | 'path' | 'text';
  text: string;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

export function approvalSubject(approval: ClaudeApproval): ApprovalSubject | null {
  const input = approval.input;
  const command = str(input.command);
  if (command) return { kind: 'command', text: command };
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const path = str(input[key]);
    if (path) return { kind: 'path', text: path };
  }
  for (const key of ['url', 'pattern', 'query']) {
    const value = str(input[key]);
    if (value) return { kind: 'text', text: value };
  }
  return approval.description ? { kind: 'text', text: approval.description } : null;
}

export interface ApprovalDiffLine {
  kind: 'del' | 'add' | 'context';
  text: string;
}

export interface ApprovalDiff {
  lines: ApprovalDiffLine[];
  /** Lines left out to keep the card compact. */
  hiddenLines: number;
}

const MAX_DIFF_LINES = 40;

function splitLines(text: string): string[] {
  const lines = text.split('\n');
  return lines.length > 1 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
}

/**
 * One replacement as diff lines: the lines both sides share at the start and
 * end are context, at most one each side, so a one-word change in a long
 * block reads as that line.
 */
function replacementLines(oldText: string, newText: string): ApprovalDiffLine[] {
  const before = oldText ? splitLines(oldText) : [];
  const after = newText ? splitLines(newText) : [];
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const lines: ApprovalDiffLine[] = [];
  if (head > 0) lines.push({ kind: 'context', text: before[head - 1] });
  for (const text of before.slice(head, before.length - tail)) lines.push({ kind: 'del', text });
  for (const text of after.slice(head, after.length - tail)) lines.push({ kind: 'add', text });
  if (tail > 0) lines.push({ kind: 'context', text: before[before.length - tail] });
  return lines;
}

/**
 * The change an Edit, MultiEdit or Write would make, as a compact diff —
 * null for any other tool. A Write is its new content (all added; what it
 * replaces is not in the call).
 */
export function approvalDiff(approval: ClaudeApproval): ApprovalDiff | null {
  const input = approval.input;
  let lines: ApprovalDiffLine[];
  switch (approval.toolName) {
    case 'Edit':
      if (typeof input.old_string !== 'string' || typeof input.new_string !== 'string') return null;
      lines = replacementLines(input.old_string, input.new_string);
      break;
    case 'MultiEdit': {
      if (!Array.isArray(input.edits)) return null;
      lines = [];
      for (const edit of input.edits as Array<Record<string, unknown>>) {
        if (!edit || typeof edit.old_string !== 'string' || typeof edit.new_string !== 'string') continue;
        if (lines.length > 0) lines.push({ kind: 'context', text: '…' });
        lines.push(...replacementLines(edit.old_string, edit.new_string));
      }
      break;
    }
    case 'Write':
      if (typeof input.content !== 'string') return null;
      lines = splitLines(input.content).map((text) => ({ kind: 'add' as const, text }));
      break;
    default:
      return null;
  }
  return lines.length > MAX_DIFF_LINES
    ? { lines: lines.slice(0, MAX_DIFF_LINES), hiddenLines: lines.length - MAX_DIFF_LINES }
    : { lines, hiddenLines: 0 };
}

const DESTINATIONS: Record<string, string> = {
  session: 'this session',
  localSettings: 'this project, for you',
  projectSettings: 'this project',
  userSettings: 'all your projects',
  cliArg: 'this session',
};

const MODES: Record<string, string> = {
  acceptEdits: 'Accept edits',
  bypassPermissions: 'Bypass permissions',
  plan: 'Plan',
  default: 'Ask before edits',
  dontAsk: "Don't ask",
};

/**
 * What "Always allow" applies, one line per suggestion the CLI made, in
 * its own terms: `Bash(npm test *)` in this project, Accept edits for this
 * session, files in /w for this session.
 */
export function describeAlwaysAllow(suggestions: readonly Record<string, unknown>[]): string[] {
  return suggestions.flatMap((s) => {
    const where = DESTINATIONS[String(s.destination)] ?? null;
    const scoped = (what: string) => (where ? `${what} — ${where}` : what);
    switch (s.type) {
      case 'addRules':
      case 'replaceRules': {
        if (s.behavior !== undefined && s.behavior !== 'allow') return [];
        const rules = Array.isArray(s.rules) ? (s.rules as Array<Record<string, unknown>>) : [];
        const names = rules.flatMap((r) => (typeof r.toolName === 'string' ? [typeof r.ruleContent === 'string' && r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName] : []));
        return names.length > 0 ? [scoped(names.join(', '))] : [];
      }
      case 'setMode':
        return typeof s.mode === 'string' ? [scoped(`${MODES[s.mode] ?? s.mode} mode`)] : [];
      case 'addDirectories': {
        const dirs = Array.isArray(s.directories) ? s.directories.filter((d): d is string => typeof d === 'string') : [];
        return dirs.length > 0 ? [scoped(`Files in ${dirs.join(', ')}`)] : [];
      }
      default:
        return [];
    }
  });
}
