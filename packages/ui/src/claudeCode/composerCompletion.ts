/**
 * The chat composer's `/` and `@` menus — what is being completed, what to
 * offer for it, and what picking one does to the text. Pure; the composer
 * owns the caret and the keys (see client `useComposerCompletion`).
 *
 * `/` completes a command, and only as the first word of the message: that
 * is the only place the CLI reads one. `@` completes a path anywhere a word
 * starts, so `a@example.com` is an address, not a mention.
 */
import { fuzzyScore } from '../utils/fuzzyFilter';
import type { ClaudeChatCommand } from './login';

export type ComposerTriggerKind = 'command' | 'file';

/** A word being completed: the text from `start` to `end` is what a pick replaces. */
export interface ComposerTrigger {
  kind: ComposerTriggerKind;
  /** What is typed after the `/` or `@`, up to the caret. */
  query: string;
  /** Where the `/` or `@` is. */
  start: number;
  /** End of the word the caret is in — a pick replaces all of it, not just what is left of the caret. */
  end: number;
}

/** Which menus this composer has: a coder without a file index has no `@`. */
export interface ComposerTriggerOptions {
  commands: boolean;
  files: boolean;
}

function wordEnd(value: string, caret: number): number {
  const rest = /^\S*/.exec(value.slice(caret));
  return caret + (rest ? rest[0].length : 0);
}

/** The word the caret is completing, or null when it is in ordinary text. */
export function composerTriggerAt(value: string, caret: number, options: ComposerTriggerOptions): ComposerTrigger | null {
  const before = value.slice(0, caret);
  if (options.commands) {
    const command = /^(\s*)\/(\S*)$/.exec(before);
    if (command) return { kind: 'command', query: command[2], start: command[1].length, end: wordEnd(value, caret) };
  }
  if (options.files) {
    const file = /(^|\s)@([^\s@]*)$/.exec(before);
    if (file) {
      const start = file.index + file[1].length;
      return { kind: 'file', query: file[2], start, end: wordEnd(value, caret) };
    }
  }
  return null;
}

/** The composer after a pick: `inserted` in place of the trigger's word, caret after it. */
export function applyCompletion(value: string, trigger: ComposerTrigger, inserted: string): { value: string; caret: number } {
  let tail = value.slice(trigger.end);
  // A pick ends in a space; the text after the word may already start with one.
  if (inserted.endsWith(' ') && /^\s/.test(tail)) tail = tail.replace(/^ /, '');
  return { value: value.slice(0, trigger.start) + inserted + tail, caret: trigger.start + inserted.length };
}

/** What picking a command puts in the composer. */
export function commandInsertion(name: string): string {
  return `/${name} `;
}

/**
 * What picking a path puts in the composer. A folder stays open (no space) so
 * the menu goes on into it, as the terminal's does; a path with a space is
 * quoted, the form both CLIs read.
 */
export function fileInsertion(path: string): string {
  if (/\s/.test(path)) return `@"${path}" `;
  return path.endsWith('/') ? `@${path}` : `@${path} `;
}

/** A command the `/` menu can offer: the CLI's (see the server's `ClaudeSlashCommand`) or one the chat answers itself. */
export interface ComposerCommand {
  name: string;
  description: string;
  argumentHint: string;
  aliases: string[];
  /** Claude Code's own, or the chat's own (`local`), rather than a skill or a user, project or plugin command. */
  builtin: boolean;
  /** Where a non-built-in one comes from (`project`, `user`), when the CLI says. */
  source: string | null;
  /** Answered by the chat itself (`/login`, `/logout`), never sent. */
  local?: boolean;
}

export type ComposerCommandGroup = 'command' | 'skill';

export interface RankedCommand {
  command: ComposerCommand;
  group: ComposerCommandGroup;
  /** Indices into `command.name` that matched, for highlighting. */
  matched: number[];
}

export function commandGroup(command: ComposerCommand): ComposerCommandGroup {
  return command.builtin || command.local ? 'command' : 'skill';
}

/** The label a skill row carries: its plugin, or where it is defined. */
export function commandTag(command: ComposerCommand): string | null {
  if (commandGroup(command) === 'command') return null;
  const colon = command.name.indexOf(':');
  if (colon > 0) return command.name.slice(0, colon);
  return command.source;
}

/** Ranking tiers: what was typed IS the name, starts it, or is scattered through it. */
const EXACT = 3000;
const PREFIX = 2000;
const WORD_PREFIX = 1000;

function scoreCommand(command: ComposerCommand, query: string): { score: number; matched: number[] } | null {
  const q = query.toLowerCase();
  const name = command.name.toLowerCase();
  const range = (from: number) => Array.from({ length: q.length }, (_, i) => from + i);
  if (name === q) return { score: EXACT, matched: range(0) };
  if (command.aliases.some((a) => a.toLowerCase() === q)) return { score: EXACT - 1, matched: [] };
  if (name.startsWith(q)) return { score: PREFIX, matched: range(0) };
  // The skill's own name inside its plugin's namespace (`brain` → `superpowers:brainstorming`).
  const local = name.indexOf(':') + 1;
  if (local > 0 && name.startsWith(q, local)) return { score: WORD_PREFIX + PREFIX / 4, matched: range(local) };
  if (command.aliases.some((a) => a.toLowerCase().startsWith(q))) return { score: WORD_PREFIX, matched: [] };
  const fuzzy = fuzzyScore(command.name, query);
  return fuzzy ? { score: fuzzy.score, matched: fuzzy.matched } : null;
}

const byGroupThenName = (a: RankedCommand, b: RankedCommand): number =>
  (a.group === b.group ? 0 : a.group === 'command' ? -1 : 1) || a.command.name.localeCompare(b.command.name);

/**
 * The commands to offer for `query`, best first. With nothing typed, the
 * whole list: commands first, then skills, each by name. Typed, the matches
 * by how well they match — exact, then name prefix, then fuzzy — with a
 * command ahead of a skill that matches as well. A name listed twice (the
 * chat's own and the CLI's) is offered once: the first one given wins.
 */
export function rankCommands(commands: readonly ComposerCommand[], query: string): RankedCommand[] {
  const unique: ComposerCommand[] = [];
  const seen = new Set<string>();
  for (const c of commands) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    unique.push(c);
  }
  if (!query) return unique.map((command) => ({ command, group: commandGroup(command), matched: [] })).sort(byGroupThenName);
  const scored: Array<RankedCommand & { score: number }> = [];
  for (const command of unique) {
    const hit = scoreCommand(command, query);
    if (hit) scored.push({ command, group: commandGroup(command), matched: hit.matched, score: hit.score });
  }
  return scored
    .sort((a, b) => b.score - a.score || byGroupThenName(a, b))
    .map(({ score: _score, ...ranked }) => ranked);
}

/**
 * Whether Enter on this row would complete nothing: the word typed already
 * is its name. Enter then sends, as it does in the terminal.
 */
export function completesNothing(trigger: ComposerTrigger, value: string, inserted: string): boolean {
  return value.slice(trigger.start, trigger.end) === inserted.trimEnd() && /^(\s|$)/.test(value.slice(trigger.end));
}

/**
 * The commands the chat answers itself (`/login`, `/logout` — see
 * `CLAUDE_CHAT_COMMANDS`), as `/` menu rows. Offered for either coder: they
 * are the only commands a Codex chat has.
 */
export function localComposerCommands(chatCommands: readonly ClaudeChatCommand[]): ComposerCommand[] {
  return chatCommands.map((c) => ({
    name: c.command.replace(/^\//, ''),
    description: c.summary,
    argumentHint: '',
    aliases: [],
    builtin: true,
    source: null,
    local: true,
  }));
}
