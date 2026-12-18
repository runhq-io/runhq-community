import { describe, it, expect } from 'vitest';
import { JOB_NOTE_CLAUDE_FLAG, JOB_NOTE_CODEX_FLAG } from '../services/coder/jobNote.js';
import { CODEX_FLAGS } from './templates.js';
import {
  AUTONOMOUS_FINISH_INSTRUCTIONS,
  LIVE_CHAT_INSTRUCTIONS,
  AUTONOMOUS_FINISH_SENTINEL,
  getTemplate,
  listTemplates,
} from './templates.js';
import { resolveShellCommand, resolveString } from './templating.js';
import { shellQuote } from '../utils/shellQuoting.js';

describe('agent template instructions', () => {
  // Mirrors the JOB_CONTEXT_VARIABLES shape passed in exec.ctx.$job at runtime
  // (see packages/protocol/src/nodeOutputSchemas.ts).
  const jobCtx = {
    $job: {
      jobId: 'job_test',
      agentName: 'TestAgent',
      taskId: 'task_test',
      taskTitle: 'A task',
      taskDescription: 'do the thing',
      allTaskDetails: 'A task\n\ndo the thing',
      projectPath: '/tmp/proj',
      channelId: 'chan_test',
    },
  };

  for (const template of listTemplates()) {
    it(`template '${template.id}': every node's instructions resolve cleanly under the standard job context`, () => {
      for (const node of template.graph.nodes) {
        const instructions = (node.data as { instructions?: unknown }).instructions;
        if (typeof instructions !== 'string') continue;
        expect(() => resolveString(instructions, jobCtx)).not.toThrow();
      }
    });
  }

  it('general seed is planner-free: no chat node, so no embedded instructions to resolve', () => {
    const general = getTemplate('general');
    // The planner chat node was retired — the conversational loop designs the
    // pipeline out-of-band, not via an in-graph node. Any string data still on
    // the seed must resolve cleanly under the standard job context.
    expect(general.graph.nodes.some(n => n.type === 'chat')).toBe(false);
    for (const node of general.graph.nodes) {
      const instructions = (node.data as { instructions?: unknown }).instructions;
      if (typeof instructions === 'string') {
        expect(() => resolveString(instructions, jobCtx)).not.toThrow();
      }
    }
  });
});

describe('agent template instructions size', () => {
  it('general seed embeds no authoring protocol (planner-free: zero instructions)', () => {
    const general = getTemplate('general');
    // The seed is a lone job-started trigger. The graph-evolution policy lives
    // in the conversational loop's prompt layers, never baked into the seed.
    // Strongest form of "bounded": there are no instruction strings at all.
    const allInstructions = general.graph.nodes
      .map(n => (n.data as { instructions?: unknown }).instructions)
      .filter((i): i is string => typeof i === 'string');
    expect(allInstructions).toHaveLength(0);
  });
});

describe('general seed is planner-free', () => {
  it('is a lone job-started trigger, no chat node, no edges', () => {
    const g = getTemplate('general').graph;
    expect(g.nodes.some(n => n.type === 'chat')).toBe(false);
    expect(g.nodes).toHaveLength(1);
    expect(g.nodes[0]!.type).toBe('trigger');
    expect((g.nodes[0]!.data as { kind?: string }).kind).toBe('job-started');
    expect(g.edges).toHaveLength(0);
  });
});

describe('widget coder templates: no worktree node (server provisions it)', () => {
  it.each([
    ['claude-code-widget', 'claude'],
    ['codex-widget', 'codex'],
  ] as const)('%s has NO worktree node and a terminal running %s wired straight off job-started', (id, cmd) => {
    const g = getTemplate(id).graph;
    const terminal = g.nodes.find(n => n.type === 'terminal')!;
    // Worktree is provisioned server-side at launch (WidgetCoderLauncher), not a node.
    expect(g.nodes.find(n => n.type === 'worktree')).toBeUndefined();
    expect(terminal).toBeTruthy();
    expect((terminal.data as { command: string }).command).toContain(cmd);
    const jobStarted = g.nodes.find(n => n.type === 'trigger' && (n.data as { kind: string }).kind === 'job-started')!;
    expect(g.edges.some(e => e.source === jobStarted.id && e.target === terminal.id)).toBe(true);
  });

  it('claude-code-widget has a chat-message trigger in addition to job-started', () => {
    const g = getTemplate('claude-code-widget').graph;
    const triggers = g.nodes.filter(n => n.type === 'trigger');
    expect(triggers).toHaveLength(2);
    expect(triggers.some(t => (t.data as { kind: string }).kind === 'job-started')).toBe(true);
    expect(triggers.some(t => (t.data as { kind: string }).kind === 'chat-message')).toBe(true);
    expect(triggers.some(t => (t.data as { kind: string }).kind === 'widget-message')).toBe(false);
    // chat-message trigger must be wired to the first-class Live Coder node
    const liveCoder = g.nodes.find(n => n.type === 'live-coder')!;
    expect(liveCoder).toBeTruthy();
    const cmTrigger = triggers.find(t => (t.data as { kind: string }).kind === 'chat-message')!;
    expect(g.edges.some(e => e.source === cmTrigger.id && e.target === liveCoder.id)).toBe(true);
    // chat-message must NOT point at the terminal node anymore (injection moved off it)
    const terminal = g.nodes.find(n => n.type === 'terminal')!;
    expect(g.edges.some(e => e.source === cmTrigger.id && e.target === terminal.id)).toBe(false);
    // total: job-started→terminal, chat-message→live-coder
    expect(g.edges).toHaveLength(2);
  });

  it('codex-widget has a chat-message trigger in addition to job-started', () => {
    const g = getTemplate('codex-widget').graph;
    const triggers = g.nodes.filter(n => n.type === 'trigger');
    expect(triggers).toHaveLength(2);
    expect(triggers.some(t => (t.data as { kind: string }).kind === 'job-started')).toBe(true);
    expect(triggers.some(t => (t.data as { kind: string }).kind === 'chat-message')).toBe(true);
    expect(triggers.some(t => (t.data as { kind: string }).kind === 'widget-message')).toBe(false);
    // chat-message trigger must be wired to the first-class Live Coder node
    const liveCoder = g.nodes.find(n => n.type === 'live-coder')!;
    expect(liveCoder).toBeTruthy();
    const cmTrigger = triggers.find(t => (t.data as { kind: string }).kind === 'chat-message')!;
    expect(g.edges.some(e => e.source === cmTrigger.id && e.target === liveCoder.id)).toBe(true);
    // chat-message must NOT point at the terminal node anymore (injection moved off it)
    const terminal = g.nodes.find(n => n.type === 'terminal')!;
    expect(g.edges.some(e => e.source === cmTrigger.id && e.target === terminal.id)).toBe(false);
    // total: job-started→terminal, chat-message→live-coder
    expect(g.edges).toHaveLength(2);
  });

  it.each([
    ['claude-code-widget', 'claude'],
    ['codex-widget', 'codex'],
  ] as const)('%s terminal node has liveCoder.kind = %s', (id, kind) => {
    const terminal = getTemplate(id).graph.nodes.find(n => n.type === 'terminal')!;
    expect((terminal.data as { liveCoder?: { kind: string } }).liveCoder?.kind).toBe(kind);
  });

  it('claude-code-widget terminal command does not contain --mcp-config', () => {
    const terminal = getTemplate('claude-code-widget').graph.nodes.find(n => n.type === 'terminal')!;
    const command = (terminal.data as { command: string }).command;
    expect(command).not.toContain('--mcp-config');
    expect(command).not.toContain('--allowedTools');
  });
});

describe('autonomous templates carry the finish-up instructions as VISIBLE command text', () => {
  // The Worktree node is pure environment provisioning — it injects nothing
  // into the prompt. The commit → push → `runhq ready-for-review` policy must
  // therefore be plainly readable (and editable) in the Terminal command.
  it.each(['claude-code-widget', 'codex-widget'] as const)('%s terminal command contains the instructions', id => {
    const terminal = getTemplate(id).graph.nodes.find(n => n.type === 'terminal')!;
    const command = (terminal.data as { command: string }).command;
    expect(command).toContain(AUTONOMOUS_FINISH_SENTINEL);
    expect(command).toContain('runhq ready-for-review');
    expect(command).toContain('git push -u origin HEAD');
  });

  it.each(['claude-code-widget', 'codex-widget'] as const)(
    '%s command resolves so the instructions land in the SAME prompt argument as the task details',
    id => {
      const terminal = getTemplate(id).graph.nodes.find(n => n.type === 'terminal')!;
      const command = (terminal.data as { command: string }).command;
      const policy = LIVE_CHAT_INSTRUCTIONS.customer;
      const resolved = resolveShellCommand(command, {
        $job: {
          taskId: 'task_1', claudeSessionId: 'aaaaaaaa-1111-5222-8333-444444444444',
          allTaskDetails: 'A task\n\ndo the thing', liveChatInstructions: policy,
        },
        $coder: { sessionId: '' },
      });
      const details = 'A task\n\ndo the thing';
      const finish = AUTONOMOUS_FINISH_INSTRUCTIONS.replace('{{$job.liveChatInstructions}}', policy);
      // Claude's launch renderer quotes the complete prompt once. Codex keeps
      // the older adjacent-quoted spelling; both are one shell argv element.
      const promptArg = id === 'claude-code-widget'
        ? shellQuote(details + finish)
        : shellQuote(details) + shellQuote(finish);
      expect(resolved).toContain(promptArg);
    },
  );

  it.each(['claude-code', 'codex'] as const)('interactive template %s does NOT carry them', id => {
    const terminal = getTemplate(id).graph.nodes.find(n => n.type === 'terminal')!;
    const command = (terminal.data as { command: string }).command;
    expect(command).not.toContain(AUTONOMOUS_FINISH_SENTINEL);
  });

  it('AUTONOMOUS_FINISH_INSTRUCTIONS leaves the say + milestone policy to the job', () => {
    expect(AUTONOMOUS_FINISH_INSTRUCTIONS).toContain('{{$job.liveChatInstructions}}');
    // The browser is not template text: every launch passes the job shell's note (services/coder/jobNote.ts).
    expect(AUTONOMOUS_FINISH_INSTRUCTIONS).not.toContain('browser');
  });
});

/**
 * The parity the codex templates were missing: claude's kickoff command is an
 * idempotent start-or-resume keyed by the task, so a restarted job picks its
 * conversation back up instead of re-reading the ticket and redoing the work.
 * Codex has no named sessions, so its command branches on the session id the
 * engine pins to the task (`{{$coder.sessionId}}`) instead.
 */
describe('codex templates start-or-resume (parity with claude-code)', () => {
  const codexTemplates = ['codex', 'codex-widget'] as const;

  const resolve = (id: (typeof codexTemplates)[number], sessionId: string) => {
    const terminal = getTemplate(id).graph.nodes.find(n => n.type === 'terminal')!;
    return resolveShellCommand((terminal.data as { command: string }).command, {
      $job: { taskId: 'task_1', allTaskDetails: 'Fix the bug', liveChatInstructions: '' },
      $coder: { sessionId },
    });
  };

  it.each(codexTemplates)('%s: with a pinned session, resumes it and does NOT re-send the task', id => {
    const cmd = resolve(id, '0e000003-0000-7000-8000-000000000000');
    // The resume branch is what actually runs...
    expect(cmd).toContain('codex resume "$S" --sandbox danger-full-access --ask-for-approval never');
    expect(cmd).toContain('S=0e000003-0000-7000-8000-000000000000');
    // ...and it carries no task details: codex already has them in the session,
    // and re-sending them would make it start the work over.
    expect(cmd).toMatch(/if \[ -n "\$S" \]; then codex resume "\$S"[^;]*;/);
    expect(cmd.split('else')[0]).not.toContain('Fix the bug');
  });

  it.each(codexTemplates)('%s: with no session yet, starts fresh with the task details', id => {
    const cmd = resolve(id, '');
    expect(cmd).toContain("S=''");
    expect(cmd).toContain(`else codex --sandbox danger-full-access --ask-for-approval never ${JOB_NOTE_CODEX_FLAG} 'Fix the bug'`);
  });

  it.each(codexTemplates)('%s: terminal node declares liveCoder.kind=codex so the engine supplies $coder', id => {
    // Without this the engine never resolves `{{$coder.sessionId}}` and the
    // command dies with UnresolvedReferenceError before it reaches the PTY.
    const terminal = getTemplate(id).graph.nodes.find(n => n.type === 'terminal')!;
    expect((terminal.data as { liveCoder?: { kind: string } }).liveCoder?.kind).toBe('codex');
    expect((terminal.data as { command: string }).command).toContain('{{$coder.sessionId}}');
  });

  it.each(codexTemplates)('%s: does not `pgrep` — liveness is answered by the engine, not a global match', id => {
    // A global `pgrep -f codex` matches ANY codex on the machine (another job's,
    // a helper), so it would skip a launch that should have happened. The engine
    // walks the PTY's own process tree instead.
    const terminal = getTemplate(id).graph.nodes.find(n => n.type === 'terminal')!;
    expect((terminal.data as { command: string }).command).not.toContain('pgrep');
  });

  it("the claude templates pin the job's session id at kickoff and resume the conversation the engine found", () => {
    for (const id of ['claude-code', 'claude-code-widget'] as const) {
      const terminal = getTemplate(id).graph.nodes.find(n => n.type === 'terminal')!;
      const command = (terminal.data as { command: string }).command;
      // Start branch: pin the derived id. Resume branch: the id the engine
      // could actually FIND (`{{$coder.sessionId}}`, '' when the CLI holds no
      // such conversation) — same start-or-resume contract as codex above, and
      // the reason a job whose conversation was never written can still start
      // one instead of dying on "No conversation found with session ID".
      expect(command).toContain('claude --session-id');
      expect(command).toContain('claude --resume');
      expect(command.match(/\{\{\$job\.claudeSessionId\}\}/g)).toHaveLength(1);
      expect(command.match(/\{\{\$coder\.sessionId\}\}/g)).toHaveLength(2); // the guard and the resume
      expect(command).not.toContain('.claude-sessions');
      expect((terminal.data as { liveCoder?: { kind: string } }).liveCoder?.kind).toBe('claude');
      expect(command).toContain('--name');
      expect(command).toContain('task:{{$job.taskId}}');
      expect(command).toContain('--dangerously-skip-permissions');
    }
  });
});

describe('template node ID generation', () => {
  it('two invocations of the same template produce different node IDs', () => {
    const a = getTemplate('general');
    const b = getTemplate('general');
    const aIds = a.graph.nodes.map(n => n.id).sort();
    const bIds = b.graph.nodes.map(n => n.id).sort();
    expect(aIds).not.toEqual(bIds);
  });

  it('no template emits a node ID with the literal suffix _default', () => {
    for (const template of listTemplates()) {
      for (const node of template.graph.nodes) {
        expect(node.id.endsWith('_default')).toBe(false);
      }
      for (const edge of template.graph.edges) {
        expect(edge.id.endsWith('_default')).toBe(false);
      }
    }
  });

  it('template edges always reference existing node IDs', () => {
    for (const template of listTemplates()) {
      const ids = new Set(template.graph.nodes.map(n => n.id));
      for (const edge of template.graph.edges) {
        expect(ids.has(edge.source)).toBe(true);
        expect(ids.has(edge.target)).toBe(true);
      }
    }
  });
});

/**
 * Every kind of coder hears of the job owner's own browser: each claude and codex launch of
 * every template passes the note the job's shell carries when there is one (services/coder/jobNote.ts).
 */
describe('every coder launch passes the browser note', () => {
  it.each(['claude-code', 'claude-code-widget', 'codex', 'codex-widget'] as const)('%s', (id) => {
    const commands = getTemplate(id).graph.nodes
      .map((n) => (n.data as { command?: unknown }).command)
      .filter((c): c is string => typeof c === 'string');
    const claude = id.startsWith('claude');
    // Each job launch carries its own permission flags (claude) or CODEX_FLAGS (codex); each is followed by the note.
    const launch = claude ? '--dangerously-skip-permissions' : CODEX_FLAGS;
    const note = claude ? JOB_NOTE_CLAUDE_FLAG : JOB_NOTE_CODEX_FLAG;
    const launches = commands.reduce((n, c) => n + c.split(launch).length - 1, 0);
    expect(launches).toBeGreaterThan(0);
    for (const c of commands) expect(c.split(`${launch} ${note}`).length).toBe(c.split(launch).length);
  });
});
