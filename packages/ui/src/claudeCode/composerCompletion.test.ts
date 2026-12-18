import { describe, it, expect } from 'vitest';
import {
  applyCompletion,
  commandInsertion,
  commandTag,
  completesNothing,
  composerTriggerAt,
  fileInsertion,
  localComposerCommands,
  rankCommands,
  type ComposerCommand,
} from './composerCompletion';
import { CLAUDE_CHAT_COMMANDS } from './login';

const BOTH = { commands: true, files: true };
/** The trigger with the caret where `|` is. */
const at = (text: string, options = BOTH) => composerTriggerAt(text.replace('|', ''), text.indexOf('|'), options);

describe('composerTriggerAt — `/`', () => {
  it('opens on a slash that starts the message, up to the caret', () => {
    expect(at('/|')).toEqual({ kind: 'command', query: '', start: 0, end: 1 });
    expect(at('/com|')).toEqual({ kind: 'command', query: 'com', start: 0, end: 4 });
    expect(at('  /com|')).toEqual({ kind: 'command', query: 'com', start: 2, end: 6 });
  });

  it('replaces the whole word the caret is in, not just what is left of it', () => {
    expect(at('/co|mpact')).toEqual({ kind: 'command', query: 'co', start: 0, end: 8 });
  });

  it('is not a command anywhere but the first word, nor once arguments are being typed', () => {
    expect(at('please /com|')).toBeNull();
    expect(at('/compact keep the tests|')).toBeNull();
    expect(at('/compact |')).toBeNull();
    expect(at('line one\n/com|')).toBeNull();
  });

  it('stays closed while the caret is outside the word', () => {
    expect(at('|/compact')).toBeNull();
  });
});

describe('composerTriggerAt — `@`', () => {
  it('opens on an @ that starts a word, anywhere in the message', () => {
    expect(at('@|')).toEqual({ kind: 'file', query: '', start: 0, end: 1 });
    expect(at('look at @src/ho|')).toEqual({ kind: 'file', query: 'src/ho', start: 8, end: 15 });
    expect(at('first line\n@read|me')).toEqual({ kind: 'file', query: 'read', start: 11, end: 18 });
  });

  it('is an address, not a mention, inside a word', () => {
    expect(at('mail a@example.com|')).toBeNull();
    expect(at('a@|')).toBeNull();
    expect(at('a@b|')).toBeNull();
  });

  it('ends at whitespace', () => {
    expect(at('@src/app.ts and |')).toBeNull();
  });

  it('only for a coder with a file index; a slash word never reads as a path', () => {
    expect(at('@src|', { commands: true, files: false })).toBeNull();
    expect(at('/compact|', { commands: false, files: true })).toBeNull();
  });
});

describe('applyCompletion', () => {
  it('puts the pick in place of the word, caret after it', () => {
    const trigger = at('/co|mpa')!;
    expect(applyCompletion('/compa', trigger, '/compact ')).toEqual({ value: '/compact ', caret: 9 });
  });

  it('keeps what follows, without doubling the space', () => {
    const value = 'read @cli and tell me';
    const trigger = composerTriggerAt(value, 9, BOTH)!;
    expect(applyCompletion(value, trigger, '@client/src/App.tsx ')).toEqual({ value: 'read @client/src/App.tsx and tell me', caret: 25 });
  });

  it('inserts paths the way both CLIs read them', () => {
    expect(commandInsertion('compact')).toBe('/compact ');
    expect(fileInsertion('src/app.ts')).toBe('@src/app.ts ');
    // A folder stays open, so the menu goes on into it.
    expect(fileInsertion('src/hooks/')).toBe('@src/hooks/');
    expect(fileInsertion('docs/My Notes.md')).toBe('@"docs/My Notes.md" ');
  });
});

describe('completesNothing', () => {
  it('is true when the word already is the pick — Enter then sends', () => {
    expect(completesNothing(at('/logout|')!, '/logout', '/logout ')).toBe(true);
    expect(completesNothing(at('/log|')!, '/log', '/logout ')).toBe(false);
  });
});

const cmd = (name: string, extra: Partial<ComposerCommand> = {}): ComposerCommand => ({
  name, description: '', argumentHint: '', aliases: [], builtin: false, source: null, ...extra,
});
const LIST: ComposerCommand[] = [
  cmd('superpowers:brainstorming'),
  cmd('codex-review', { source: 'project' }),
  cmd('compact', { builtin: true }),
  cmd('context', { builtin: true }),
  cmd('usage', { builtin: true, aliases: ['cost', 'stats'] }),
  cmd('code-review:code-review'),
  cmd('config', { builtin: true }),
];
const names = (query: string, list = LIST) => rankCommands(list, query).map((r) => r.command.name);

describe('rankCommands', () => {
  it('lists everything with nothing typed: commands first, then skills, each by name', () => {
    expect(names('')).toEqual(['compact', 'config', 'context', 'usage', 'code-review:code-review', 'codex-review', 'superpowers:brainstorming']);
  });

  it('puts the exact name first, then names that start with what was typed', () => {
    expect(names('co').slice(0, 5)).toEqual(['compact', 'config', 'context', 'code-review:code-review', 'codex-review']);
    expect(names('compact')[0]).toBe('compact');
  });

  it("finds a plugin skill by its own name, and a command by its alias", () => {
    expect(names('brain')[0]).toBe('superpowers:brainstorming');
    expect(names('cost')[0]).toBe('usage');
  });

  it('matches scattered letters, and drops what does not match', () => {
    expect(names('cpt')).toContain('compact');
    expect(names('zzz')).toEqual([]);
  });

  it('marks what matched in the name, for highlighting', () => {
    expect(rankCommands(LIST, 'brain')[0].matched).toEqual([12, 13, 14, 15, 16]);
    expect(rankCommands(LIST, 'com')[0].matched).toEqual([0, 1, 2]);
  });

  it("offers a name once, the chat's own over the CLI's", () => {
    const local = localComposerCommands(CLAUDE_CHAT_COMMANDS);
    const ranked = rankCommands([...local, cmd('login', { description: 'from the CLI' })], 'log');
    expect(ranked.map((r) => r.command.name)).toEqual(['login', 'logout']);
    expect(ranked[0].command.local).toBe(true);
  });

  it('labels a skill with its plugin or where it is defined; commands carry none', () => {
    expect(commandTag(cmd('superpowers:brainstorming'))).toBe('superpowers');
    expect(commandTag(cmd('codex-review', { source: 'project' }))).toBe('project');
    expect(commandTag(cmd('compact', { builtin: true }))).toBeNull();
  });
});
