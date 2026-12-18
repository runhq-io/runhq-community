/**
 * How one Claude Code tool call reads as a sentence: an action and its subject
 * — "Read `src/foo.ts`", "Searched for "pattern"", "Ran `pnpm test`".
 *
 * Pure and input-only (the call's name + arguments), so every surface that
 * describes a coder's work says it the same way: the web/mobile Formatted job
 * chat (`claudeToolLine` in @runhq/ui adds the result note + status on top of
 * this) and the workspace server, which mirrors a ticket coder's tool steps to
 * the widget's ticket conversation (server/src/services/liveTranscriptMirror.ts).
 */

export type ClaudeToolSubjectStyle = 'code' | 'quote' | 'plain';

export interface ClaudeToolPhraseResult {
  /** The action, past tense, e.g. "Read", "Searched for". */
  verb: string;
  /** What it acted on, or null when the call had nothing identifying. */
  subject: string | null;
  /** How to set the subject: a path/command, a search term, or plain words. */
  subjectStyle: ClaudeToolSubjectStyle;
}

interface ToolPhrase {
  verb: string;
  /** The input key that identifies the call; omitted when the verb says it all. */
  arg?: string;
  style?: ClaudeToolSubjectStyle;
}

/**
 * The small explicit table: only where the generic reading (humanised name +
 * first identifying argument) would be poor. Everything else derives.
 */
const TOOL_PHRASES: Record<string, ToolPhrase> = {
  Read: { verb: 'Read', arg: 'file_path', style: 'code' },
  Edit: { verb: 'Edited', arg: 'file_path', style: 'code' },
  MultiEdit: { verb: 'Edited', arg: 'file_path', style: 'code' },
  Write: { verb: 'Wrote', arg: 'file_path', style: 'code' },
  NotebookEdit: { verb: 'Edited notebook', arg: 'notebook_path', style: 'code' },
  Bash: { verb: 'Ran', arg: 'command', style: 'code' },
  Grep: { verb: 'Searched for', arg: 'pattern', style: 'quote' },
  Glob: { verb: 'Looked for files matching', arg: 'pattern', style: 'code' },
  LS: { verb: 'Listed', arg: 'path', style: 'code' },
  Task: { verb: 'Delegated', arg: 'description', style: 'plain' },
  Agent: { verb: 'Delegated', arg: 'description', style: 'plain' },
  WebFetch: { verb: 'Fetched', arg: 'url', style: 'code' },
  WebSearch: { verb: 'Searched the web for', arg: 'query', style: 'quote' },
  TodoWrite: { verb: 'Updated the task list' },
  ToolSearch: { verb: 'Looked up tools' },
  TaskGet: { verb: 'Looked up task', arg: 'taskId', style: 'plain' },
  TaskList: { verb: 'Listed tasks' },
  TaskCreate: { verb: 'Created a task', arg: 'subject', style: 'quote' },
  TaskUpdate: { verb: 'Updated task', arg: 'taskId', style: 'plain' },
  AskUserQuestion: { verb: 'Asked a question' },
  Skill: { verb: 'Used skill', arg: 'skill', style: 'plain' },
};

/** Input keys most likely to identify a call, in order, for tools the table does not know. */
const IDENTIFYING_KEYS = ['file_path', 'path', 'command', 'pattern', 'query', 'url', 'description', 'name', 'title', 'taskId', 'id'];

const MAX_SUBJECT_CHARS = 60;

/** `ToolSearch` → "Tool search", `mcp__linear__create_issue` → "Create issue". */
export function humanizeToolName(name: string): string {
  const last = name.includes('__') ? name.split('__').filter(Boolean).pop() ?? name : name;
  const words = last
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}

/** Collapse whitespace and cut to `max` characters with an ellipsis. */
export function truncateToolText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : flat.slice(0, max - 1).trimEnd() + '…';
}

/** A short id is friendlier than a full uuid in a sentence. */
function shortenId(value: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value.slice(0, 8) : value;
}

function identifyingArgument(input: Record<string, unknown>, preferred?: string): string | null {
  const keys = preferred ? [preferred, ...IDENTIFYING_KEYS] : IDENTIFYING_KEYS;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  for (const value of Object.values(input)) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/** The verb + subject of a tool call, from its name and arguments alone. */
export function claudeToolPhrase(name: string, rawInput: unknown): ClaudeToolPhraseResult {
  const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<string, unknown>;
  const phrase = TOOL_PHRASES[name];
  const verb = phrase?.verb ?? humanizeToolName(name);
  // A table entry with no `arg` is a complete sentence on its own.
  const raw = phrase && !phrase.arg ? null : identifyingArgument(input, phrase?.arg);
  const subject = raw ? truncateToolText(shortenId(raw), MAX_SUBJECT_CHARS) : null;
  return { verb, subject, subjectStyle: phrase?.style ?? 'plain' };
}
