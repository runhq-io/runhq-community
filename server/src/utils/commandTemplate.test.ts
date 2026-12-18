import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolveCommandTemplate, shellEscape } from './commandTemplate.js';

/**
 * Run a resolved command through real bash and return the argv `command` would
 * have received. A shell function shadows the binary, so nothing is executed.
 */
function argvFor(shellSource: string, command: string): string[] {
  const script = `${command}() { for a in "$@"; do printf '%s\\0' "$a"; done; }\n${shellSource}`;
  const parts = execFileSync('bash', ['-c', script], { encoding: 'utf8' }).split('\0');
  parts.pop();
  return parts;
}

describe('shellEscape', () => {
  it('returns simple strings unquoted', () => {
    expect(shellEscape('hello')).toBe('hello');
  });

  it('wraps strings with spaces in single quotes', () => {
    expect(shellEscape('hello world')).toBe("'hello world'");
  });

  it('escapes internal single quotes', () => {
    expect(shellEscape("it's")).toBe("'it'\\''s'");
  });

  it('wraps strings with newlines', () => {
    expect(shellEscape('line1\nline2')).toBe("'line1\nline2'");
  });

  it('wraps strings with double quotes', () => {
    expect(shellEscape('say "hi"')).toBe("'say \"hi\"'");
  });

  it('returns empty string for empty input', () => {
    expect(shellEscape('')).toBe("''");
  });
});

describe('resolveCommandTemplate', () => {
  it('replaces a single variable', () => {
    expect(resolveCommandTemplate('echo {{TASK_ID}}', { TASK_ID: 'todo_abc123' }))
      .toBe('echo todo_abc123');
  });

  it('replaces multiple different variables', () => {
    const result = resolveCommandTemplate(
      'claude {{ALL_TASK_DETAILS}} --name {{TASK_ID}}',
      { ALL_TASK_DETAILS: { value: 'Fix the bug', escape: true }, TASK_ID: 'todo_abc123' },
    );
    expect(result).toBe("claude 'Fix the bug' --name todo_abc123");
  });

  it('shell-escapes values marked for escaping', () => {
    const result = resolveCommandTemplate(
      'echo {{TITLE}}',
      { TITLE: { value: "it's broken", escape: true } },
    );
    expect(result).toBe("echo 'it'\\''s broken'");
  });

  it('leaves unknown variables as-is', () => {
    expect(resolveCommandTemplate('echo {{UNKNOWN}}', { TASK_ID: 'x' }))
      .toBe('echo {{UNKNOWN}}');
  });

  it('returns command unchanged when no variables present', () => {
    expect(resolveCommandTemplate('npm run dev', {}))
      .toBe('npm run dev');
  });

  it('handles multiple occurrences of the same variable', () => {
    expect(resolveCommandTemplate('{{TASK_ID}} and {{TASK_ID}}', { TASK_ID: 'todo_1' }))
      .toBe('todo_1 and todo_1');
  });

  it('returns command unchanged when command is empty', () => {
    expect(resolveCommandTemplate('', { TASK_ID: 'x' })).toBe('');
  });

  it('handles multiline task details with escaping', () => {
    const details = 'Title: Fix bug\nDescription: The form breaks\nComment: urgent';
    const result = resolveCommandTemplate(
      'claude {{DETAILS}}',
      { DETAILS: { value: details, escape: true } },
    );
    expect(result).toBe("claude 'Title: Fix bug\nDescription: The form breaks\nComment: urgent'");
  });

  // An author quoting the placeholder themselves is the intuitive spelling, and
  // it used to destroy the value: the author's quote and the escaper's quote
  // collapsed into '' , closing the run so the rest was word-split as bare
  // shell and the first newline ended the command entirely.
  it('does not double-quote a placeholder the author already single-quoted', () => {
    const details = '# Task: fix it\n\n## Description\nthe form breaks';
    const result = resolveCommandTemplate(
      "claude '{{DETAILS}}' --name x",
      { DETAILS: { value: details, escape: true } },
    );
    expect(result).toBe("claude '# Task: fix it\n\n## Description\nthe form breaks' --name x");
    expect(result).not.toContain("claude ''#");
    expect(argvFor(result, 'claude')).toEqual([details, '--name', 'x']);
  });

  it('does not double-quote a placeholder the author already double-quoted', () => {
    const result = resolveCommandTemplate(
      'claude "{{DETAILS}}"',
      { DETAILS: { value: 'a "b" $HOME', escape: true } },
    );
    expect(argvFor(result, 'claude')).toEqual(['a "b" $HOME']);
  });

  it('keeps a single-quoted value with internal quotes intact', () => {
    const result = resolveCommandTemplate(
      "claude '{{DETAILS}}'",
      { DETAILS: { value: "it's broken", escape: true } },
    );
    expect(argvFor(result, 'claude')).toEqual(["it's broken"]);
  });
});
