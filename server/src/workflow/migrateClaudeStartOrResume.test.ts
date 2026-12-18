import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  claudeStartOrResumeInCommand,
  addClaudeStartOrResumeToDefinition,
} from './migrateClaudeStartOrResume.js';
import { resolveShellCommand } from './templating.js';
import { jobClaudeSessionId } from '../services/claudeSessions/jobSession.js';

const TASK_ID = '0e000020-0000-4000-8000-000000000000';
const SESSION_ID = jobClaudeSessionId(TASK_ID);

/**
 * The terminal command stored for a job whose Run button was dead: the marker file
 * `~/.claude-sessions/<taskId>` existed, the CLI had no conversation under the
 * pinned id, so every run took the `[ -f "$M" ]` branch and printed
 * "No conversation found with session ID: 2aa23297-…" (verified against claude
 * 2.1.273).
 */
const STORED_KICKOFF =
  'mkdir -p ~/.claude-sessions; M=~/.claude-sessions/{{$job.taskId}}; ' +
  'if pgrep -f "claude .*task:{{$job.taskId}}" >/dev/null 2>&1; ' +
  'then echo "claude session already active for task {{$job.taskId}}"; ' +
  'elif [ -f "$M" ]; then claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}} --dangerously-skip-permissions; ' +
  'else touch "$M"; claude --session-id {{$job.claudeSessionId}} {{$job.allTaskDetails}} --name task:{{$job.taskId}} --dangerously-skip-permissions; fi';

/** The live-coder command the same job stored: an unguarded `--resume`. */
const STORED_LIVE_CODER =
  'claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}} {{$trigger.message}} --dangerously-skip-permissions';

const ctx = (coderSessionId: string) => ({
  $job: { taskId: TASK_ID, claudeSessionId: SESSION_ID, allTaskDetails: '# Task: do the thing' },
  $coder: { sessionId: coderSessionId },
  $trigger: { message: 'ping' },
});

/** argv the shadowed `claude` receives when the resolved source runs under real bash. */
function argvFor(shellSource: string): string[] {
  const script = `claude() { for a in "$@"; do printf '%s\\0' "$a"; done; }\n${shellSource}`;
  const home = mkdtempSync(join(tmpdir(), 'runhq-migr-'));
  const file = join(home, 'run.sh');
  writeFileSync(file, script);
  const parts = execFileSync('bash', [file], { encoding: 'utf8', env: { ...process.env, HOME: home } }).split('\0');
  parts.pop();
  return parts;
}

describe('claudeStartOrResumeInCommand — stored kickoff', () => {
  const migrated = claudeStartOrResumeInCommand(STORED_KICKOFF);

  it('drops the marker file entirely', () => {
    expect(migrated).not.toContain('.claude-sessions');
    expect(migrated).not.toContain('$M');
    expect(migrated).not.toContain('touch');
  });

  it('starts the session when the engine found no conversation', () => {
    const argv = argvFor(resolveShellCommand(migrated, ctx('')));
    expect(argv[0]).toBe('--session-id');
    expect(argv[1]).toBe(SESSION_ID);
    expect(argv[2]).toBe('# Task: do the thing');
  });

  it('resumes when the engine found the conversation', () => {
    const argv = argvFor(resolveShellCommand(migrated, ctx(SESSION_ID)));
    expect(argv[0]).toBe('--resume');
    expect(argv[1]).toBe(SESSION_ID);
    expect(argv).not.toContain('--session-id');
  });

  it('keeps the already-running guard and the finish-up prompt the user may have edited', () => {
    expect(migrated).toContain('pgrep -f "claude .*task:{{$job.taskId}}"');
    expect(migrated).toContain('{{$job.allTaskDetails}}');
  });

  it('is idempotent', () => {
    expect(claudeStartOrResumeInCommand(migrated)).toBe(migrated);
  });
});

describe('claudeStartOrResumeInCommand — stored live-coder resume', () => {
  const migrated = claudeStartOrResumeInCommand(STORED_LIVE_CODER);

  it('resumes the conversation when there is one', () => {
    const argv = argvFor(resolveShellCommand(migrated, ctx(SESSION_ID)));
    expect(argv[0]).toBe('--resume');
    expect(argv[1]).toBe(SESSION_ID);
    expect(argv).toContain('ping');
  });

  it('starts the conversation on the message when there is none', () => {
    const argv = argvFor(resolveShellCommand(migrated, ctx('')));
    expect(argv[0]).toBe('--session-id');
    expect(argv[1]).toBe(SESSION_ID);
    expect(argv).toContain('ping');
    expect(argv).not.toContain('--resume');
  });

  it("keeps the user's own flags on both branches", () => {
    for (const sid of ['', SESSION_ID]) {
      const argv = argvFor(resolveShellCommand(migrated, ctx(sid)));
      expect(argv).toContain('--dangerously-skip-permissions');
      expect(argv).toContain(`task:${TASK_ID}`);
    }
  });

  it('is idempotent', () => {
    expect(claudeStartOrResumeInCommand(migrated)).toBe(migrated);
  });

  it('survives a trailing comment in an edited command (the `; fi` footgun)', () => {
    const edited = `${STORED_LIVE_CODER} # keep this`;
    const file = join(mkdtempSync(join(tmpdir(), 'runhq-migr-')), 'run.sh');
    writeFileSync(file, resolveShellCommand(claudeStartOrResumeInCommand(edited), ctx('')));
    expect(() => execFileSync('bash', ['-n', file])).not.toThrow();
  });
});

describe('claudeStartOrResumeInCommand — left alone', () => {
  it('leaves a command with no claude resume untouched', () => {
    const cmd = 'npm run dev';
    expect(claudeStartOrResumeInCommand(cmd)).toBe(cmd);
  });

  it('leaves a hand-written resume of some other session untouched', () => {
    const cmd = 'claude --resume 11111111-2222-3333-4444-555555555555';
    expect(claudeStartOrResumeInCommand(cmd)).toBe(cmd);
  });

  it('leaves a half-recognised marker command untouched rather than half-rewriting it', () => {
    // Marker prelude, but a hand-edited branch we cannot reason about: rewriting
    // only the parts we recognise would leave `$M` referenced but never set.
    const cmd =
      'mkdir -p ~/.claude-sessions; M=~/.claude-sessions/{{$job.taskId}}; ' +
      'if [ -f "$M" ] && [ -s "$M" ]; then claude --resume {{$job.claudeSessionId}}; else claude; fi';
    expect(claudeStartOrResumeInCommand(cmd)).toBe(cmd);
  });
});

describe('addClaudeStartOrResumeToDefinition', () => {
  const def = (nodes: unknown[]) => JSON.stringify({ nodes, edges: [] });

  it('rewrites terminal and live-coder nodes and tags the terminal as a claude coder', () => {
    const json = def([
      { id: 'a', type: 'terminal', data: { command: STORED_KICKOFF } },
      { id: 'b', type: 'live-coder', data: { kind: 'claude', command: STORED_LIVE_CODER } },
    ]);
    const out = addClaudeStartOrResumeToDefinition(json);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!) as { nodes: { data: Record<string, unknown> }[] };
    expect(parsed.nodes[0]!.data.command).toBe(claudeStartOrResumeInCommand(STORED_KICKOFF));
    // Without the tag the engine resolves no `$coder` for the node and the
    // rewritten command would die with UnresolvedReferenceError at launch.
    expect(parsed.nodes[0]!.data.liveCoder).toEqual({ kind: 'claude' });
    expect(parsed.nodes[1]!.data.command).toBe(claudeStartOrResumeInCommand(STORED_LIVE_CODER));
  });

  it('keeps an existing liveCoder tag (and its chatPrompt) as it is', () => {
    const json = def([
      { id: 'a', type: 'terminal', data: { command: STORED_KICKOFF, liveCoder: { kind: 'claude', chatPrompt: 'mine' } } },
    ]);
    const parsed = JSON.parse(addClaudeStartOrResumeToDefinition(json)!) as { nodes: { data: Record<string, unknown> }[] };
    expect(parsed.nodes[0]!.data.liveCoder).toEqual({ kind: 'claude', chatPrompt: 'mine' });
  });

  it('returns null when nothing needed changing', () => {
    expect(addClaudeStartOrResumeToDefinition(def([
      { id: 'a', type: 'terminal', data: { command: 'npm run dev' } },
    ]))).toBeNull();
    expect(addClaudeStartOrResumeToDefinition('not json')).toBeNull();
  });

  it('does not touch codex nodes', () => {
    const codex = 'S={{$coder.sessionId}}; if [ -n "$S" ]; then codex resume "$S"; else codex hi; fi';
    expect(addClaudeStartOrResumeToDefinition(def([
      { id: 'a', type: 'terminal', data: { command: codex, liveCoder: { kind: 'codex' } } },
    ]))).toBeNull();
  });
});
