import { describe, it, expect } from 'vitest';
import { fileSuggestionPathsFrom, slashCommandsFrom, terminalOnlyCommandsFrom } from './slashCommands.js';

// Rows as claude 2.1.337 lists them in its `initialize` answer.
const DOCTOR = {
  name: 'doctor',
  description: "Health-check the user's Claude Code setup and fix issues: diagnose installation health — what the `claude doctor` terminal diagnostics cover — …",
  argumentHint: '[prompt-audit [<path>]]',
  aliases: ['checkup'],
  builtin: true,
  menuDescription: 'Health-check your setup and fix issues: installation, unused extensions, duplicated or bloated memory files, slow hooks, updates, permissions',
};
const PROJECT_SKILL = {
  name: 'codex-review',
  description: 'Run an adversarial Claude↔Codex review loop on a change before merge. (project)',
  argumentHint: '',
  descriptionEnding: ' (project)',
};
const PLUGIN_SKILL = { name: 'superpowers:brainstorming', description: '(superpowers) You MUST use this before any creative work', argumentHint: '' };
const MODEL = { name: 'model', description: 'Set the AI model for Claude Code', argumentHint: '<model>', builtin: true };

describe('slashCommandsFrom', () => {
  it('keeps what the menu shows: the short menu description, the argument hint, aliases, and whose it is', () => {
    expect(slashCommandsFrom([DOCTOR, MODEL])).toEqual([
      { name: 'doctor', description: DOCTOR.menuDescription, argumentHint: '[prompt-audit [<path>]]', aliases: ['checkup'], builtin: true, source: null },
      { name: 'model', description: 'Set the AI model for Claude Code', argumentHint: '<model>', aliases: [], builtin: true, source: null },
    ]);
  });

  it("moves the CLI's source suffix out of the sentence into its own label", () => {
    expect(slashCommandsFrom([PROJECT_SKILL])[0]).toMatchObject({
      description: 'Run an adversarial Claude↔Codex review loop on a change before merge.',
      source: 'project',
      builtin: false,
    });
    expect(slashCommandsFrom([PLUGIN_SKILL])[0]).toMatchObject({ name: 'superpowers:brainstorming', source: null, builtin: false });
  });

  it('skips rows that cannot be sent as /name, repeats, and junk', () => {
    expect(slashCommandsFrom([MODEL, { ...MODEL, description: 'again' }, { name: 'two words', description: '' }, null, 7, { description: 'no name' }]).map((c) => c.name)).toEqual(['model']);
    expect(slashCommandsFrom(undefined)).toEqual([]);
    expect(slashCommandsFrom({ commands: [] })).toEqual([]);
  });
});

describe('terminalOnlyCommandsFrom', () => {
  it("reads system/init's TUI-only names; an older CLI without the field says nothing", () => {
    expect(terminalOnlyCommandsFrom({ type: 'system', subtype: 'init', terminal_slash_commands: ['doctor', 'color', 'focus', 'reload-plugins'] }))
      .toEqual(new Set(['doctor', 'color', 'focus', 'reload-plugins']));
    expect(terminalOnlyCommandsFrom({ type: 'system', subtype: 'init' })).toBeNull();
  });
});

describe('fileSuggestionPathsFrom', () => {
  it("returns the CLI's paths in its order, folders with their slash", () => {
    expect(fileSuggestionPathsFrom({ suggestions: [{ path: 'client/src/hooks/' }, { path: 'client/src/hooks/usePromptHistory.ts' }, { nope: 1 }, { path: '' }], cwd: '/w' }))
      .toEqual(['client/src/hooks/', 'client/src/hooks/usePromptHistory.ts']);
    expect(fileSuggestionPathsFrom({})).toEqual([]);
  });
});
