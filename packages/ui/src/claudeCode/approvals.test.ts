import { describe, it, expect } from 'vitest';
import { approvalDiff, approvalSubject, describeAlwaysAllow } from './approvals';
import { sideQuestionOf } from './sideQuestion';
import type { ClaudeApproval } from './reducer';

const approval = (toolName: string, input: Record<string, unknown>, extra: Partial<ClaudeApproval> = {}): ClaudeApproval => ({
  toolUseId: 'toolu_1', toolName, input, inputTruncated: false, description: null, title: null, reason: null,
  blockedPath: null, alwaysAllow: null, oneTap: true, defaultToNo: false, agentId: null, ...extra,
});

describe('approvalSubject', () => {
  it('is the command, else the file, else the CLI label', () => {
    expect(approvalSubject(approval('Bash', { command: 'npm test', description: 'Run tests' }))).toEqual({ kind: 'command', text: 'npm test' });
    expect(approvalSubject(approval('Edit', { file_path: '/w/a.txt', old_string: 'a', new_string: 'b' }))).toEqual({ kind: 'path', text: '/w/a.txt' });
    expect(approvalSubject(approval('WebFetch', { url: 'https://x.test', prompt: 'p' }))).toEqual({ kind: 'text', text: 'https://x.test' });
    expect(approvalSubject(approval('mcp__x__y', {}, { description: 'Do the thing' }))).toEqual({ kind: 'text', text: 'Do the thing' });
    expect(approvalSubject(approval('mcp__x__y', {}))).toBeNull();
  });
});

describe('approvalDiff', () => {
  it('an Edit is the changed lines, with one line of context each side', () => {
    const diff = approvalDiff(approval('Edit', { file_path: '/w/a.ts', old_string: 'a\nb\nOLD\nc\nd', new_string: 'a\nb\nNEW\nc\nd' }));
    expect(diff).toEqual({
      hiddenLines: 0,
      lines: [
        { kind: 'context', text: 'b' },
        { kind: 'del', text: 'OLD' },
        { kind: 'add', text: 'NEW' },
        { kind: 'context', text: 'c' },
      ],
    });
  });

  it('a Write is its content, added; a long one says how much is left out', () => {
    const content = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n') + '\n';
    const diff = approvalDiff(approval('Write', { file_path: '/w/a.ts', content }))!;
    expect(diff.lines).toHaveLength(40);
    expect(diff.lines.every((l) => l.kind === 'add')).toBe(true);
    expect(diff.hiddenLines).toBe(10);
  });

  it('a MultiEdit is each replacement, separated', () => {
    const diff = approvalDiff(approval('MultiEdit', { file_path: '/w/a', edits: [{ old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: '' }] }))!;
    expect(diff.lines.map((l) => `${l.kind}:${l.text}`)).toEqual(['del:x', 'add:y', 'context:…', 'del:p']);
  });

  it('anything else has no diff', () => {
    expect(approvalDiff(approval('Bash', { command: 'ls' }))).toBeNull();
  });
});

describe('describeAlwaysAllow — the suggestions claude 2.1.337 made', () => {
  it('a Bash rule and a directory', () => {
    expect(describeAlwaysAllow([
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo hi *' }], behavior: 'allow', destination: 'localSettings' },
      { type: 'addDirectories', directories: ['/w'], destination: 'session' },
    ])).toEqual(['Bash(echo hi *) — this project, for you', 'Files in /w — this session']);
  });

  it("an Edit's mode switch", () => {
    expect(describeAlwaysAllow([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])).toEqual(['Accept edits mode — this session']);
  });

  it('never describes a deny rule as allowing', () => {
    expect(describeAlwaysAllow([{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'deny', destination: 'session' }])).toEqual([]);
  });
});

describe('sideQuestionOf', () => {
  it('reads /btw and its question', () => {
    expect(sideQuestionOf('/btw what does foo do?')).toBe('what does foo do?');
    expect(sideQuestionOf('  /btw  ')).toBe('');
    expect(sideQuestionOf('/btwx')).toBeNull();
    expect(sideQuestionOf('btw hi')).toBeNull();
  });
});
