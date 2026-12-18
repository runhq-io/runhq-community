import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { addCodexResumeToDefinition } from './migrateCodexResume.js';
import { CODEX_LIVE_CODER_COMMAND, getTemplate, LIVE_CHAT_INSTRUCTIONS } from './templates.js';
import { wrapCodexCommandWithResume } from './migrateCodexResume.js';
import { resolveShellCommand } from './templating.js';

/** The codex terminal command exactly as it shipped before this change. */
const LEGACY_CODEX_COMMAND =
  "codex --sandbox danger-full-access --ask-for-approval never {{$job.allTaskDetails}}'\n\n---\ncommit and push.'";

const LEGACY_LIVE_CODER_COMMAND =
  'S={{$coder.sessionId}}; if [ -n "$S" ]; then codex resume "$S" {{$trigger.message}}; ' +
  'else codex --sandbox danger-full-access --ask-for-approval never {{$trigger.message}}; fi';

const def = (nodes: unknown[]) => JSON.stringify({ nodes, edges: [] });
const parse = (json: string) => JSON.parse(json) as { nodes: any[] };

describe('addCodexResumeToDefinition', () => {
  it('wraps an existing codex terminal command in the start-or-resume branch', () => {
    const out = addCodexResumeToDefinition(
      def([{ id: 't1', type: 'terminal', data: { command: LEGACY_CODEX_COMMAND, liveCoder: { kind: 'codex' } } }]),
    );
    const command = parse(out!).nodes[0].data.command as string;

    expect(command).toContain('S={{$coder.sessionId}}');
    expect(command).toContain('if [ -n "$S" ]; then codex resume "$S" --sandbox danger-full-access --ask-for-approval never;');
    // The user's own command survives verbatim as the fresh-start branch.
    expect(command).toContain(`else ${LEGACY_CODEX_COMMAND}\nfi`);
  });

  it('produces a command the engine can actually resolve, both ways', () => {
    const out = addCodexResumeToDefinition(
      def([{ id: 't1', type: 'terminal', data: { command: LEGACY_CODEX_COMMAND } }]),
    );
    const command = parse(out!).nodes[0].data.command as string;
    const ctx = (sessionId: string) => ({
      $job: { taskId: 'task_1', allTaskDetails: 'Fix it' },
      $coder: { sessionId },
    });

    expect(resolveShellCommand(command, ctx(''))).toContain("S=''");
    expect(resolveShellCommand(command, ctx('0e000003-0000-7000-8000-000000000000')))
      .toContain('S=0e000003-0000-7000-8000-000000000000');
  });

  it('tags an untagged codex terminal so the engine supplies $coder to it', () => {
    // Without liveCoder.kind the engine never resolves {{$coder.sessionId}} and the
    // rewritten command would die with UnresolvedReferenceError at launch.
    const out = addCodexResumeToDefinition(
      def([{ id: 't1', type: 'terminal', data: { command: LEGACY_CODEX_COMMAND } }]),
    );
    expect(parse(out!).nodes[0].data.liveCoder).toEqual({ kind: 'codex' });
  });

  it('is idempotent — a graph that already resumes is left alone', () => {
    const current = getTemplate('codex').graph.nodes.find(n => n.type === 'terminal')!;
    const already = def([{ id: 't1', type: 'terminal', data: { ...current.data } }]);
    expect(addCodexResumeToDefinition(already)).toBeNull();
    // ...and re-running over its own output changes nothing.
    const once = addCodexResumeToDefinition(
      def([{ id: 't1', type: 'terminal', data: { command: LEGACY_CODEX_COMMAND } }]),
    )!;
    expect(addCodexResumeToDefinition(once)).toBeNull();
  });

  it('never touches a claude terminal', () => {
    const claude = getTemplate('claude-code').graph.nodes.find(n => n.type === 'terminal')!;
    expect(addCodexResumeToDefinition(def([{ id: 't1', type: 'terminal', data: { ...claude.data } }]))).toBeNull();
  });

  it('never touches a plain shell terminal that merely mentions codex', () => {
    const nodes = [{ id: 't1', type: 'terminal', data: { command: 'git commit -m "switch to codex"' } }];
    expect(addCodexResumeToDefinition(def(nodes))).toBeNull();
  });

  it('refreshes a live-coder node still on the old default (no flags on resume)', () => {
    const out = addCodexResumeToDefinition(
      def([{ id: 'lc1', type: 'live-coder', data: { kind: 'codex', command: LEGACY_LIVE_CODER_COMMAND } }]),
    );
    expect(parse(out!).nodes[0].data.command).toBe(CODEX_LIVE_CODER_COMMAND);
  });

  it('leaves a user-EDITED live-coder command alone', () => {
    const mine = 'S={{$coder.sessionId}}; codex resume "$S" --model o3 {{$trigger.message}}';
    const nodes = [{ id: 'lc1', type: 'live-coder', data: { kind: 'codex', command: mine } }];
    expect(addCodexResumeToDefinition(def(nodes))).toBeNull();
  });

  it('returns null for junk input', () => {
    expect(addCodexResumeToDefinition('not json')).toBeNull();
    expect(addCodexResumeToDefinition('{}')).toBeNull();
  });
});


/** Is this a syntactically valid shell program? Asks bash, rather than guessing. */
function isValidShell(command: string): boolean {
  try {
    execFileSync('bash', ['-n'], { input: command, stdio: ['pipe', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

/**
 * These are STORED commands people have edited. `… ; fi` on one line is a live
 * footgun: a trailing comment swallows the `fi`, and a trailing `&` turns it into
 * `&; fi`. Both are syntax errors — the migration would have silently broken a
 * working terminal node. `fi` therefore goes on its own line.
 */
describe('the wrapped command is valid shell for commands people actually write', () => {
  const cases: Array<[string, string]> = [
    ['plain', 'codex --sandbox danger-full-access {{$job.allTaskDetails}}'],
    ['trailing comment', 'codex --sandbox danger-full-access {{$job.allTaskDetails}} # keep this'],
    ['backgrounded', 'codex --sandbox danger-full-access {{$job.allTaskDetails}} &'],
    ['piped', 'codex --sandbox danger-full-access {{$job.allTaskDetails}} | tee /tmp/log'],
    ['chained', 'codex --sandbox danger-full-access {{$job.allTaskDetails}} && echo done'],
    ['already ends in a semicolon', 'codex --sandbox danger-full-access {{$job.allTaskDetails}};'],
  ];

  it.each(cases)('%s', (_name, command) => {
    // Substitute the placeholders the way the engine does, then ask bash.
    const wrapped = wrapCodexCommandWithResume(command)
      .replace('{{$coder.sessionId}}', "'0e000003-0000-7000-8000-000000000000'")
      .replace('{{$job.allTaskDetails}}', "'do the thing'");
    expect(isValidShell(wrapped)).toBe(true);
  });

  it('the shipped codex template command is valid shell too', () => {
    const terminal = getTemplate('codex').graph.nodes.find(n => n.type === 'terminal')!;
    const resolved = resolveShellCommand((terminal.data as { command: string }).command, {
      $job: { taskId: 't', allTaskDetails: "Fix it — it's broken\n\nwith 'quotes'", liveChatInstructions: LIVE_CHAT_INSTRUCTIONS.customer },
      $coder: { sessionId: '' },
    });
    expect(isValidShell(resolved)).toBe(true);
  });
});

describe('a command that already references {{$coder.sessionId}} is left ALONE', () => {
  // We deliberately do not try to infer whether a stored command launches codex. A
  // regex cannot answer it: it false-positives on quoted text (`echo "; codex"`) and
  // false-negatives on real invocations (`env DEBUG=1 codex`, `nohup codex`,
  // `command codex`, `if codex --version; then …`). Guessing wrong tags a node as a
  // coder, which makes the engine skip it whenever a codex is alive in that terminal
  // and records a bogus launch for the task. So we touch none of them — and nothing
  // breaks, because the engine binds `$coder` on EVERY terminal node.
  it.each([
    ['a hand-written resume command', 'S={{$coder.sessionId}}; codex resume "$S"'],
    ['a command that merely logs the id', 'echo {{$coder.sessionId}} >> /tmp/sessions.log'],
    ['a command with codex inside a quoted string', 'echo "; codex" {{$coder.sessionId}}'],
    ['our own wrapped output', 'S={{$coder.sessionId}}; if [ -n "$S" ]; then codex resume "$S"; else codex hi\nfi'],
  ])('%s', (_name, command) => {
    expect(addCodexResumeToDefinition(def([{ id: 't1', type: 'terminal', data: { command } }]))).toBeNull();
  });

  it('and the shipped template — already resuming and tagged — is untouched', () => {
    const current = getTemplate('codex').graph.nodes.find(n => n.type === 'terminal')!;
    expect(addCodexResumeToDefinition(def([{ id: 't1', type: 'terminal', data: { ...current.data } }]))).toBeNull();
  });
});

describe('the first token must BE codex, not merely start with it', () => {
  // `/^codex\b/` treated `codex-wrapper --help` and `codex.beta run` as codex, because
  // `-` and `.` are word boundaries. Wrapping those rewrites a stored command that has
  // nothing to do with the codex CLI.
  it.each([
    ['codex-wrapper --help {{$job.allTaskDetails}}'],
    ['codex.beta run {{$job.allTaskDetails}}'],
    ['codexify {{$job.allTaskDetails}}'],
    ['./codex {{$job.allTaskDetails}}'],
  ])('leaves %s alone', command => {
    expect(addCodexResumeToDefinition(def([{ id: 't1', type: 'terminal', data: { command } }]))).toBeNull();
  });

  it.each([
    ['codex {{$job.allTaskDetails}}'],
    ['codex --sandbox danger-full-access {{$job.allTaskDetails}}'],
  ])('still wraps %s', command => {
    const out = addCodexResumeToDefinition(def([{ id: 't1', type: 'terminal', data: { command } }]));
    expect(parse(out!).nodes[0].data.liveCoder).toEqual({ kind: 'codex' });
  });
});
