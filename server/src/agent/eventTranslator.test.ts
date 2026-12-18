/**
 * Unit tests for EventTranslator.
 *
 * Validates the translation table between ToolAgentLoop's domain-specific
 * events and the unified AgentRun event taxonomy. The translator is the
 * core contract that every surface (chat, workflow-node, scheduled, webhook)
 * depends on — bugs here break observability across all of them.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ToolAgentLoop } from '@runhq/server-runtime';
import { EventTranslator } from './eventTranslator.js';
import type {
  AgentRunEvents,
  ClarificationRequest,
  TerminalFailure,
  ToolEndEvent,
} from './types.js';

// ---------------------------------------------------------------------------
// Minimal ToolAgentLoop stub — only the EventEmitter surface is exercised.
// EventTranslator subscribes to events; the loop's behaviour is irrelevant.
// ---------------------------------------------------------------------------

function makeLoopStub(): EventEmitter {
  return new EventEmitter();
}

function recordEvents<E extends keyof AgentRunEvents>(
  t: EventTranslator,
  event: E,
): Array<Parameters<AgentRunEvents[E]>[0]> {
  const out: Array<Parameters<AgentRunEvents[E]>[0]> = [];
  t.emitter.on(event, ((e: Parameters<AgentRunEvents[E]>[0]) => out.push(e)) as AgentRunEvents[E]);
  return out;
}

// ---------------------------------------------------------------------------

describe('EventTranslator', () => {
  let loop: EventEmitter;
  let t: EventTranslator;

  beforeEach(() => {
    loop = makeLoopStub();
    // EventTranslator only uses the loop's EventEmitter `on` method; cast
    // through unknown is the cleanest way to satisfy the public type.
    t = new EventTranslator(loop as unknown as ToolAgentLoop);
  });

  // -------------------------------------------------------------------------
  // text + thinking deltas
  // -------------------------------------------------------------------------

  it('translates claude:response to text.delta with monotonic turn counter', () => {
    const deltas = recordEvents(t, 'text.delta');
    loop.emit('claude:response', 'first reply', { costCents: 0, balanceCents: 100, inputTokens: 50, outputTokens: 25 });
    loop.emit('claude:response', 'second reply', { costCents: 0, balanceCents: 100, inputTokens: 30, outputTokens: 15 });
    expect(deltas).toEqual([
      { turn: 1, chunk: 'first reply' },
      { turn: 2, chunk: 'second reply' },
    ]);
    expect(t.stats.turns).toBe(2);
    expect(t.stats.inputTokens).toBe(80);
    expect(t.stats.outputTokens).toBe(40);
    expect(t.stats.lastAssistantText).toBe('second reply');
    expect(t.stats.lastVisibleText).toBe('second reply');
  });

  it('does not emit text.delta when claude:response text is empty', () => {
    const deltas = recordEvents(t, 'text.delta');
    loop.emit('claude:response', '');
    expect(deltas).toEqual([]);
    expect(t.stats.turns).toBe(1); // turn still increments — the model produced *something*
  });

  it('emits thinking.delta with monotonic chunkSeq scoped to the current turn', () => {
    const deltas = recordEvents(t, 'thinking.delta');
    loop.emit('claude:thinking', 'thought a');
    loop.emit('claude:thinking', 'thought b');
    // New turn begins — chunkSeq resets to 0.
    loop.emit('claude:response', 'reply 1');
    loop.emit('claude:thinking', 'thought c');
    expect(deltas).toEqual([
      { turn: 0, chunkSeq: 0, chunk: 'thought a' },
      { turn: 0, chunkSeq: 1, chunk: 'thought b' },
      { turn: 1, chunkSeq: 0, chunk: 'thought c' },
    ]);
    expect(t.stats.lastVisibleText).toBe('thought c');
  });

  // -------------------------------------------------------------------------
  // tool start/end + structured envelope
  // -------------------------------------------------------------------------

  it('translates tool:start and tool:end to structured envelopes', () => {
    const starts = recordEvents(t, 'tool.start');
    const ends = recordEvents(t, 'tool.end');
    loop.emit('tool:start', { id: 'tu_1', name: 'file_read', input: { path: 'a.md' } });
    loop.emit('tool:end',
      { id: 'tu_1', name: 'file_read', input: { path: 'a.md' } },
      { success: true, output: 'file contents' },
    );
    expect(starts).toEqual([{ id: 'tu_1', name: 'file_read', input: { path: 'a.md' } }]);
    expect(ends).toHaveLength(1);
    const end = ends[0]! as ToolEndEvent;
    expect(end.ok).toBe(true);
    expect(end.name).toBe('file_read');
    if (end.ok) expect(end.output).toBe('file contents');
    expect(t.stats.toolCallCount).toBe(1);
    expect(t.stats.failureCount).toBe(0);
  });

  it('translates a failed tool result to a structured error envelope', () => {
    const ends = recordEvents(t, 'tool.end');
    loop.emit('tool:start', { id: 'tu_1', name: 'http_request', input: { url: 'https://x' } });
    loop.emit('tool:end',
      { id: 'tu_1', name: 'http_request', input: { url: 'https://x' } },
      { success: false, error: 'connection timed out after 30s' },
    );
    expect(ends).toHaveLength(1);
    const end = ends[0]! as ToolEndEvent;
    expect(end.ok).toBe(false);
    if (!end.ok) {
      expect(end.error.code).toBe('timeout');
      expect(end.error.retryable).toBe(true);
      expect(end.error.message).toBe('connection timed out after 30s');
    }
    expect(t.stats.failureCount).toBe(1);
  });

  it('classifies common error patterns into codes', () => {
    const ends = recordEvents(t, 'tool.end');
    const cases: Array<[string, string]> = [
      ['ENOENT: no such file', 'not_found'],
      ['EACCES: permission denied', 'permission_denied'],
      ['rate limit exceeded (429)', 'rate_limited'],
      ['aborted by user', 'aborted'],
      ['something else broke', 'tool_error'],
    ];
    for (let i = 0; i < cases.length; i++) {
      const [msg, expectedCode] = cases[i]!;
      loop.emit('tool:start', { id: `tu_${i}`, name: 't', input: {} });
      loop.emit('tool:end',
        { id: `tu_${i}`, name: 't', input: {} },
        { success: false, error: msg },
      );
    }
    const codes = ends.filter((e): e is Extract<ToolEndEvent, { ok: false }> => !e.ok).map(e => e.error.code);
    expect(codes).toEqual(['not_found', 'permission_denied', 'rate_limited', 'aborted', 'tool_error']);
  });

  it('measures tool latency between start and end', async () => {
    const ends = recordEvents(t, 'tool.end');
    loop.emit('tool:start', { id: 'tu_1', name: 't', input: {} });
    await new Promise(r => setTimeout(r, 10));
    loop.emit('tool:end',
      { id: 'tu_1', name: 't', input: {} },
      { success: true, output: 'ok' },
    );
    expect(ends[0]!.latencyMs).toBeGreaterThanOrEqual(5);
  });

  // -------------------------------------------------------------------------
  // clarification
  // -------------------------------------------------------------------------

  it('translates state:waiting_for_user to an open clarification request', () => {
    const reqs = recordEvents(t, 'clarification.requested');
    const states = recordEvents(t, 'state.changed');
    loop.emit('state:waiting_for_user', 'What topic should I write about?', 'no topic provided');
    expect(reqs).toEqual<ClarificationRequest[]>([
      { kind: 'open', question: 'What topic should I write about?', reason: 'no topic provided' },
    ]);
    expect(states.at(-1)).toEqual({ prev: 'running', next: 'awaiting_user' });
  });

  it('translates state:waiting_for_choice to a choice clarification request', () => {
    const reqs = recordEvents(t, 'clarification.requested');
    loop.emit('state:waiting_for_choice', {
      question: 'Which file?',
      options: ['a.md', 'b.md'],
      context: 'multiple matches',
      allowCustom: true,
    });
    expect(reqs).toHaveLength(1);
    const r = reqs[0]!;
    if (r.kind !== 'choice') throw new Error('expected choice kind');
    expect(r.options).toEqual(['a.md', 'b.md']);
    expect(r.allowCustom).toBe(true);
    expect(r.context).toBe('multiple matches');
  });

  it('emits clarification.received and transitions back to running when notified', () => {
    const received = recordEvents(t, 'clarification.received');
    const states = recordEvents(t, 'state.changed');
    loop.emit('state:waiting_for_user', 'Pick one');
    t.notifyClarificationReceived('option A');
    expect(received).toEqual([{ answer: 'option A' }]);
    expect(states.map(s => s.next)).toEqual(['awaiting_user', 'running']);
  });

  // -------------------------------------------------------------------------
  // terminal failures
  // -------------------------------------------------------------------------

  it('translates state:error to terminal.failure and switches to error state', () => {
    const failures = recordEvents(t, 'terminal.failure');
    const states = recordEvents(t, 'state.changed');
    loop.emit('state:error', 'Claude API returned 500');
    expect(failures).toEqual<TerminalFailure[]>([
      { code: 'agent_loop_error', message: 'Claude API returned 500' },
    ]);
    expect(states.at(-1)).toEqual({ prev: 'running', next: 'error' });
    expect(t.stats.terminalFailure).toEqual(failures[0]);
  });

  it('translates state:usage_limit into a coded terminal.failure', () => {
    const failures = recordEvents(t, 'terminal.failure');
    loop.emit('state:usage_limit', { code: 'NO_SUBSCRIPTION', plan: 'free' });
    expect(failures).toHaveLength(1);
    expect(failures[0]!.code).toBe('NO_SUBSCRIPTION');
    expect(failures[0]!.message).toBe('A RunHQ plan is required. Choose one in Settings › Billing.');
  });

  // The cloud API's sentence says why the credit
  // ran out and what fixes it; the translator passes it through verbatim.
  it('translates state:usage_limit INSUFFICIENT_CREDITS with the API\'s own message', () => {
    const failures = recordEvents(t, 'terminal.failure');
    const message = 'Auto-refill reached its $100 monthly limit. Raise the limit in Settings › Billing.';
    loop.emit('state:usage_limit', { code: 'INSUFFICIENT_CREDITS', balanceCents: 42, message, fix: 'raise_limit' });
    expect(failures[0]!.code).toBe('INSUFFICIENT_CREDITS');
    expect(failures[0]!.message).toBe(message);
  });

  it('names the fix for INSUFFICIENT_CREDITS when the API sent no message', () => {
    const failures = recordEvents(t, 'terminal.failure');
    loop.emit('state:usage_limit', { code: 'INSUFFICIENT_CREDITS', balanceCents: 42 });
    expect(failures[0]!.message).toBe('Out of AI credit. Add credit or turn on auto-refill in Settings › Billing.');
  });

  // Ticket e0100023: platform credit exhaustion is NOT the workspace's
  // billing — the message must say so instead of pointing at the cloud console
  // billing, and must not fall through to the generic "Usage limit hit".
  it('translates state:usage_limit PLATFORM_CREDITS_EXHAUSTED without blaming the workspace', () => {
    const failures = recordEvents(t, 'terminal.failure');
    loop.emit('state:usage_limit', { code: 'PLATFORM_CREDITS_EXHAUSTED', message: 'x' });
    expect(failures[0]!.code).toBe('PLATFORM_CREDITS_EXHAUSTED');
    expect(failures[0]!.message).toMatch(/platform/i);
    expect(failures[0]!.message).toMatch(/not .*(workspace|your)/i);
    expect(failures[0]!.message).not.toContain('Top up');
    expect(failures[0]!.message).not.toContain('Usage limit hit');
  });

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  it('emits run.complete with the last assistant text on loop:stop', () => {
    const completes = recordEvents(t, 'run.complete');
    loop.emit('claude:response', 'final reply');
    loop.emit('loop:stop', 'complete');
    expect(completes).toEqual([{ finalText: 'final reply' }]);
  });

  it('does not overwrite an error state with complete when loop:stop fires after an error', () => {
    const states = recordEvents(t, 'state.changed');
    loop.emit('state:error', 'boom');
    loop.emit('loop:stop', 'error');
    // Final transition is still error → no further state.changed.
    expect(states.map(s => s.next)).toEqual(['error']);
  });

  it('ignores state:waiting_for_worker_proposal (out of scope for AgentRun)', () => {
    const reqs = recordEvents(t, 'clarification.requested');
    loop.emit('state:waiting_for_worker_proposal', { workers: [], context: '' });
    expect(reqs).toEqual([]);
  });
});
