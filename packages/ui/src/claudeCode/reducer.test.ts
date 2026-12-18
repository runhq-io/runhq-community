import { describe, it, expect } from 'vitest';
import {
  reduceClaudeEvents,
  reduceClaudeEvent,
  mergeBlocks,
  initialClaudeState,
  STREAMING_ID,
  isClaudeInterruptMarker,
  queuedTurnUuid,
  type ClaudeBlock,
} from './reducer';

function toolBlocks(blocks: ClaudeBlock[]) {
  return blocks.filter((b): b is Extract<ClaudeBlock, { kind: 'tool' }> => b.kind === 'tool');
}

describe('claude reducer', () => {
  it('captures session header from system/init', () => {
    const s = reduceClaudeEvents([
      { type: 'system', subtype: 'init', session_id: 'cs-1', model: 'claude-opus', cwd: '/proj' },
    ]);
    expect(s.claudeSessionId).toBe('cs-1');
    expect(s.model).toBe('claude-opus');
    expect(s.cwd).toBe('/proj');
  });

  it('renders an assistant text turn', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hello there' }] } },
    ]);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0].blocks).toEqual([{ kind: 'text', text: 'Hello there' }]);
    expect(s.thinking).toBe(true);
  });

  it('streams partial text deltas then supersedes them with the full snapshot', () => {
    let s = initialClaudeState;
    s = reduceClaudeEvent(s, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } });
    s = reduceClaudeEvent(s, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } });
    // During streaming there is a transient turn.
    expect(s.turns[0].id).toBe(STREAMING_ID);
    expect(s.turns[0].blocks).toEqual([{ kind: 'text', text: 'Hello' }]);
    // The authoritative assistant snapshot replaces the streaming turn (no dup).
    s = reduceClaudeEvent(s, { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hello' }] } });
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0].id).toBe('m1');
    expect(s.turns[0].blocks).toEqual([{ kind: 'text', text: 'Hello' }]);
  });

  it('pairs a tool_use with its later tool_result by id', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [
        { type: 'text', text: 'Editing the file.' },
        { type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: '/a.ts' } },
      ] } },
      { type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'tu-1', content: 'File updated', is_error: false },
      ] } },
    ]);
    const tools = toolBlocks(s.turns[0].blocks);
    expect(tools).toHaveLength(1);
    expect(tools[0].tool.name).toBe('Edit');
    expect(tools[0].tool.result).toEqual({ content: 'File updated', isError: false });
  });

  it('flattens array-shaped tool_result content and flags errors', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu-9', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'tu-9', content: [{ type: 'text', text: 'boom' }], is_error: true },
      ] } },
    ]);
    const tools = toolBlocks(s.turns[0].blocks);
    expect(tools[0].tool.result).toEqual({ content: 'boom', isError: true });
  });

  it('renders a replayed user message as a user turn (text content)', () => {
    const s = reduceClaudeEvents([
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'fix the bug' }] } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'On it.' }] } },
    ]);
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'assistant']);
    expect(s.turns[0].blocks).toEqual([{ kind: 'text', text: 'fix the bug' }]);
  });

  it('treats string-shaped user content as a user turn', () => {
    const s = reduceClaudeEvents([{ type: 'user', message: { role: 'user', content: 'hello' } }]);
    expect(s.turns[0]).toMatchObject({ role: 'user', blocks: [{ kind: 'text', text: 'hello' }] });
  });

  it('clears thinking and records cost on result', () => {
    let s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'done' }] } },
    ]);
    expect(s.thinking).toBe(true);
    s = reduceClaudeEvent(s, { type: 'result', subtype: 'success', total_cost_usd: 0.0421 });
    expect(s.thinking).toBe(false);
    expect(s.lastCostUsd).toBeCloseTo(0.0421);
  });

  it('handles multiple assistant turns interleaved with tool calls', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'contents' }] } },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Here is the summary' }] } },
    ]);
    expect(s.turns.map((t) => t.id)).toEqual(['m1', 'm2']);
    expect(toolBlocks(s.turns[0].blocks)[0].tool.result?.content).toBe('contents');
    expect(s.turns[1].blocks).toEqual([{ kind: 'text', text: 'Here is the summary' }]);
  });

  it('folds synthetic lifecycle events (auth_required / error / exited / trimmed)', () => {
    expect(reduceClaudeEvents([{ type: 'runhq:auth_required', message: 'Please log in' }])).toMatchObject({
      authRequired: true,
      authMessage: 'Please log in',
    });
    expect(reduceClaudeEvents([{ type: 'runhq:error', message: 'spawn failed' }])).toMatchObject({ error: 'spawn failed' });
    expect(reduceClaudeEvents([{ type: 'runhq:exited', code: 1 }])).toMatchObject({ exited: true, exitCode: 1 });
    expect(reduceClaudeEvents([{ type: 'runhq:trimmed' }])).toMatchObject({ trimmed: true });
  });

  it('opens the sign-in gate on auth_ok, so a replay that went through a sign-in lands on the chat', () => {
    const state = reduceClaudeEvents([
      { type: 'runhq:auth_required', message: 'Codex is not signed in on this workspace.' },
      { type: 'runhq:auth_ok' },
    ]);
    expect(state).toMatchObject({ authRequired: false, authMessage: null });
  });

  it('clears the refused turn\'s error when the gate opens: that turn is being run again', () => {
    const state = reduceClaudeEvents([
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'unexpected status 401 Unauthorized' },
      { type: 'runhq:auth_required', message: 'Codex is not signed in on this workspace.' },
      { type: 'runhq:auth_ok' },
    ]);
    expect(state.error).toBeNull();
  });

  it('ignores unknown/noise events without mutating turns', () => {
    const base = reduceClaudeEvents([{ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } }]);
    const after = reduceClaudeEvent(base, { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50 });
    expect(after.turns).toBe(base.turns);
  });
});

describe('claude reducer — one message split across events', () => {
  // Verified against claude 2.1.252: the CLI emits one `assistant` event per
  // content block, every one carrying the same message id. Treating the second
  // event as a fresh snapshot deletes the text that preceded the tool call.
  const SPLIT_MESSAGE = [
    { type: 'assistant', message: { id: 'msg_A', content: [{ type: 'thinking', thinking: 'let me look' }] } },
    { type: 'assistant', message: { id: 'msg_A', content: [{ type: 'text', text: 'Listing now.' }] } },
    { type: 'assistant', message: { id: 'msg_A', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo HELLO' } }] } },
  ];

  it('keeps the text a message said before its tool call', () => {
    const s = reduceClaudeEvents(SPLIT_MESSAGE);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0].blocks).toEqual([
      { kind: 'thinking', text: 'let me look' },
      { kind: 'text', text: 'Listing now.' },
      { kind: 'tool', tool: { id: 'toolu_1', name: 'Bash', input: { command: 'echo HELLO' } } },
    ]);
  });

  it('still attaches the tool result to the merged tool card', () => {
    const s = reduceClaudeEvents([
      ...SPLIT_MESSAGE,
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'HELLO' }] } },
    ]);
    const tool = s.turns[0].blocks.find((b) => b.kind === 'tool') as Extract<ClaudeBlock, { kind: 'tool' }>;
    expect(tool.tool.result).toEqual({ content: 'HELLO', isError: false });
    expect(s.turns[0].blocks.some((b) => b.kind === 'text' && b.text === 'Listing now.')).toBe(true);
  });

  it('is also correct for a cumulative-snapshot emitter (no duplicated blocks)', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'msg_B', content: [{ type: 'text', text: 'Working' }] } },
      { type: 'assistant', message: { id: 'msg_B', content: [
        { type: 'text', text: 'Working' },
        { type: 'tool_use', id: 't2', name: 'Read', input: {} },
      ] } },
    ]);
    expect(s.turns[0].blocks).toEqual([
      { kind: 'text', text: 'Working' },
      { kind: 'tool', tool: { id: 't2', name: 'Read', input: {} } },
    ]);
  });
});

describe('mergeBlocks', () => {
  it('upserts a tool by id and preserves an already-attached result', () => {
    const existing: ClaudeBlock[] = [
      { kind: 'tool', tool: { id: 't1', name: 'Bash', input: {}, result: { content: 'out', isError: false } } },
    ];
    const merged = mergeBlocks(existing, [
      { kind: 'tool', tool: { id: 't1', name: 'Bash', input: { command: 'ls' } } },
    ]);
    expect(merged).toEqual([
      { kind: 'tool', tool: { id: 't1', name: 'Bash', input: { command: 'ls' }, result: { content: 'out', isError: false } } },
    ]);
  });

  it('appends distinct text and skips an identical repeat', () => {
    const merged = mergeBlocks([{ kind: 'text', text: 'a' }], [
      { kind: 'text', text: 'a' },
      { kind: 'text', text: 'b' },
    ]);
    expect(merged).toEqual([{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }]);
  });

  it('keeps text and thinking with the same content apart', () => {
    const merged = mergeBlocks([{ kind: 'thinking', text: 'same' }], [{ kind: 'text', text: 'same' }]);
    expect(merged).toHaveLength(2);
  });
});

describe('claude reducer — conversation identity', () => {
  it('learns the conversation id from the manager before the first turn', () => {
    const s = reduceClaudeEvents([
      { type: 'runhq:session', claudeSessionId: 'sess-1', cwd: '/proj', resumed: true },
    ]);
    expect(s).toMatchObject({ claudeSessionId: 'sess-1', cwd: '/proj', resumed: true });
  });

  it('follows a later system/init that reports a different id', () => {
    const s = reduceClaudeEvents([
      { type: 'runhq:session', claudeSessionId: 'sess-1', cwd: '/proj', resumed: false },
      { type: 'system', subtype: 'init', session_id: 'sess-2', model: 'claude-opus-5', cwd: '/proj' },
    ]);
    expect(s.claudeSessionId).toBe('sess-2');
    expect(s.model).toBe('claude-opus-5');
  });
});

describe('claude reducer — turn lifecycle', () => {
  it('shows Claude as working the moment the user turn is echoed back', () => {
    const s = reduceClaudeEvents([{ type: 'user', message: { role: 'user', content: 'do the thing' } }]);
    expect(s.thinking).toBe(true);
  });

  it('does not mark thinking for a bare tool_result', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } },
      { type: 'result', subtype: 'success' },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } },
    ]);
    expect(s.thinking).toBe(false);
  });

  it('gives replayed user turns stable ids from their transcript uuid', () => {
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u-1', message: { role: 'user', content: 'first' } },
      { type: 'user', uuid: 'u-2', message: { role: 'user', content: 'second' } },
    ]);
    expect(s.turns.map((t) => t.id)).toEqual(['user-u-1', 'user-u-2']);
  });
});

describe('claude reducer — seeded conversation history', () => {
  // The server seeds a resumed conversation into the replay buffer and closes
  // it with `runhq:history`, so history and live output are one stream.
  const HISTORY = [
    { type: 'runhq:session', claudeSessionId: 'sess-1', cwd: '/proj', resumed: true },
    { type: 'user', uuid: 'u-1', message: { role: 'user', content: 'what did we decide?' } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'We decided X.' }] } },
    { type: 'runhq:history', trimmed: false },
  ];

  it('renders history the same way it renders new turns', () => {
    const s = reduceClaudeEvents(HISTORY);
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'assistant']);
    expect(s.turns[1].blocks).toEqual([{ kind: 'text', text: 'We decided X.' }]);
    expect(s.claudeSessionId).toBe('sess-1');
    expect(s.resumed).toBe(true);
  });

  it('does not leave a spinner up for a turn that finished on another device', () => {
    // History always ends after an assistant event, which marks `thinking`.
    expect(reduceClaudeEvents(HISTORY.slice(0, -1)).thinking).toBe(true);
    expect(reduceClaudeEvents(HISTORY).thinking).toBe(false);
  });

  it('tells the user when only the tail of the conversation was loaded', () => {
    const s = reduceClaudeEvents([...HISTORY.slice(0, -1), { type: 'runhq:history', trimmed: true }]);
    expect(s.trimmed).toBe(true);
  });

  it('continues seamlessly into live turns after the marker', () => {
    const s = reduceClaudeEvents([
      ...HISTORY,
      { type: 'user', message: { role: 'user', content: 'and now?' } },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Now Y.' }] } },
      { type: 'result', subtype: 'success' },
    ]);
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(s.thinking).toBe(false);
  });
});

describe('claude reducer — failures the CLI reports in message clothing', () => {
  // Shapes captured from claude 2.1.209 with a revoked OAuth token.
  const SYNTHETIC_AUTH_FAILURE = {
    type: 'assistant',
    message: {
      id: 'b6e08629',
      model: '<synthetic>',
      role: 'assistant',
      content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.' }],
    },
  };
  const AUTH_FAILURE_RESULT = {
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 401,
    result: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
    total_cost_usd: 0,
  };

  it('does not render a synthetic (CLI-authored) assistant message as a turn', () => {
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } },
      SYNTHETIC_AUTH_FAILURE,
    ]);
    expect(s.turns.map((t) => t.role)).toEqual(['user']);
    expect(s.error).toMatch(/Failed to authenticate/);
    expect(s.thinking).toBe(false);
  });

  it('turns a 401 into the login card', () => {
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } },
      SYNTHETIC_AUTH_FAILURE,
      AUTH_FAILURE_RESULT,
    ]);
    // The card says it; a banner too would outlive the sign-in.
    expect(s.error).toBeNull();
    expect(s.authRequired).toBe(true);
    expect(s.authMessage).toMatch(/401/);
    expect(s.thinking).toBe(false);
  });

  it('an is_error result that is not an auth failure is an error, not a login prompt', () => {
    const s = reduceClaudeEvents([
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Prompt is too long' },
    ]);
    expect(s.error).toBe('Prompt is too long');
    expect(s.authRequired).toBe(false);
  });

  it('surfaces api_retry while it lasts and clears it on progress', () => {
    let s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } },
      { type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, error_status: 401, error: 'authentication_failed' },
    ]);
    expect(s.retry).toEqual({ attempt: 2, maxRetries: 10, error: 'authentication_failed', status: 401 });
    expect(s.thinking).toBe(true);
    s = reduceClaudeEvent(s, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } } });
    expect(s.retry).toBeNull();
  });

  it('a new user turn clears the previous turn\'s error', () => {
    let s = reduceClaudeEvents([{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Prompt is too long' }]);
    expect(s.error).not.toBeNull();
    s = reduceClaudeEvent(s, { type: 'user', uuid: 'u2', message: { content: [{ type: 'text', text: 'again' }] } });
    expect(s.error).toBeNull();
    expect(s.thinking).toBe(true);
  });
});

describe('claude reducer — the interrupt marker', () => {
  it('renders "[Request interrupted by user]" as a notice that ends the turn, not as a user message', () => {
    let s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'count to 300' }] } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '1 2 3' } } },
    ]);
    expect(s.thinking).toBe(true);
    s = reduceClaudeEvent(s, {
      type: 'user',
      uuid: 'u2',
      message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] },
    });
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'notice']);
    expect(s.turns[1].blocks).toEqual([{ kind: 'text', text: '[Request interrupted by user]' }]);
    // The streamed partial is not kept as a phantom assistant turn.
    expect(s.turns.some((t) => t.id === STREAMING_ID)).toBe(false);
    expect(s.thinking).toBe(false);
  });

  it('keeps a reply stopped mid-way: the partial message, then the interrupt (claude 2.1.337; Codex files the same)', () => {
    // What the CLI sends on an interrupt mid-reply: the deltas so far, the
    // partial message (no stop_reason), the marker, the text-less result.
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'write an essay' }] } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'A lighthouse\nstands' } } },
      { type: 'assistant', uuid: 'msg_1', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'A lighthouse\nstands' }] } },
      { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true },
    ]);
    expect(s.turns.map((t) => t.role)).toEqual(['user', 'assistant', 'notice']);
    expect(s.turns[1].blocks).toEqual([{ kind: 'text', text: 'A lighthouse\nstands' }]);
    expect(s.thinking).toBe(false);
    expect(s.error).toBeNull();
  });

  it('does not report the interrupt\'s own is_error result as an error', () => {
    // Captured from claude 2.1.209: the marker, then a text-less
    // `error_during_execution` result. The user asked for this.
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'count' }] } },
      { type: 'user', uuid: 'u2', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0.0006 },
    ]);
    expect(s.error).toBeNull();
    expect(s.thinking).toBe(false);
    expect(s.lastCostUsd).toBe(0.0006);
  });

  it('still reports a text-less failure that was not an interrupt', () => {
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'count' }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true },
    ]);
    expect(s.error).toMatch(/error_during_execution/);
  });

  it('recognises the tool-use variant and nothing else', () => {
    expect(isClaudeInterruptMarker('[Request interrupted by user for tool use]')).toBe(true);
    expect(isClaudeInterruptMarker('  [Request interrupted by user]\n')).toBe(true);
    expect(isClaudeInterruptMarker('please stop')).toBe(false);
    expect(isClaudeInterruptMarker('[Request interrupted by user] and then more')).toBe(false);
  });
});

describe('claude reducer — turn boundaries and attachment kind', () => {
  it('stops "working" on an assistant message that ended its turn, but not on a partial or a tool call', () => {
    const partial = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', message: { id: 'm1', stop_reason: null, content: [{ type: 'text', text: 'Hel' }] } },
    ]);
    expect(partial.thinking).toBe(true);

    const tool = reduceClaudeEvent(partial, {
      type: 'assistant',
      message: { id: 'm1', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
    });
    expect(tool.thinking).toBe(true);

    const done = reduceClaudeEvent(tool, {
      type: 'assistant',
      message: { id: 'm2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] },
    });
    expect(done.thinking).toBe(false);
    // A later `result` (the live process path) is still fine.
    expect(reduceClaudeEvent(done, { type: 'result', total_cost_usd: 0.01 }).thinking).toBe(false);
  });

  it('records the attachment kind and terminal from the session announcement', () => {
    const s = reduceClaudeEvents([
      { type: 'runhq:session', claudeSessionId: 'cs-1', cwd: '/p', resumed: true, kind: 'mirror', terminalId: 'terminal-3' },
    ]);
    expect(s.kind).toBe('mirror');
    expect(s.terminalId).toBe('terminal-3');
    expect(initialClaudeState.kind).toBe('process');
  });

  it('keeps the working indicator up when a mirror opens mid-turn, and drops it otherwise', () => {
    const history = [
      { type: 'runhq:session', claudeSessionId: 'cs-1', cwd: '/p', resumed: true, kind: 'mirror' },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'still going?' } },
    ];
    expect(reduceClaudeEvents([...history, { type: 'runhq:history', trimmed: false, inFlight: true }]).thinking).toBe(true);
    expect(reduceClaudeEvents([...history, { type: 'runhq:history', trimmed: false }]).thinking).toBe(false);
  });
});

describe('claude reducer — session settings', () => {
  it('tracks the announced settings, and the model with them', () => {
    const s = reduceClaudeEvents([
      { type: 'runhq:settings', model: 'sonnet', permissionMode: 'acceptEdits', effort: 'high', models: [{ value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: '' }] },
    ]);
    expect(s.settings).toEqual({ model: 'sonnet', permissionMode: 'acceptEdits', effort: 'high', models: [{ value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: '' }] });
    expect(s.model).toBe('sonnet');
    // A later announcement without a model list keeps the list already known.
    const next = reduceClaudeEvent(s, { type: 'runhq:settings', model: 'sonnet', permissionMode: 'plan', effort: 'high' });
    expect(next.settings.permissionMode).toBe('plan');
    expect(next.settings.models).toHaveLength(1);
  });
});

describe('claude reducer — the CLI\'s own slash-command records', () => {
  it('drops the invocation and shows the outcome as a status line, not as something the person said', () => {
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>sonnet</command-args>' } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: '<local-command-stdout>Set model to sonnet (claude-sonnet-5)</local-command-stdout>' } },
    ]);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toMatchObject({ role: 'notice', blocks: [{ kind: 'text', text: 'Set model to sonnet (claude-sonnet-5)' }] });
    expect(s.thinking).toBe(false);
  });
});

describe('claude reducer — a message sent from here, until the CLI takes it up', () => {
  // The CLI says nothing about a sent message until its turn takes it up: one
  // sent mid-turn is queued silently until the next tool boundary, then echoed
  // (`isReplay`) with the uuid the server gave it — verified on 2.1.267. The
  // server announces the send as `runhq:queued` at once, under that uuid.
  //
  // An IDLE session, though, starts on the message right away: measured on
  // 2.1.267, the echo lands 0.9–2.7s after the send and the reply follows
  // within a second. Nothing is queued in that case — the message is the
  // next turn — so it is drawn as one from the start, rather than dimmed
  // under "Queued" until the echo arrives.
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const queued = (uuid: string, text: string) => ({
    type: 'runhq:queued', uuid, timestamp: '2026-09-10T16:21:34.000Z',
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
  const echo = (uuid: string, text: string) => ({
    type: 'user', uuid, isReplay: true, message: { role: 'user', content: text },
  });

  it('shows the message the moment it is sent, as queued rather than as part of the conversation', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 6' } }] } },
      queued('q1', 'also say hello'),
    ]);
    expect(s.turns).toHaveLength(1);
    expect(s.queued).toEqual([{ id: 'user-q1', role: 'user', blocks: [{ kind: 'text', text: 'also say hello' }], uuid: 'q1', at: Date.parse('2026-09-10T16:21:34.000Z') }]);
    // The CLI has not started on it, so this says nothing about a turn being in flight.
    expect(s.thinking).toBe(true);
  });

  it('a message sent while nothing is in flight is the next turn, not a queued one', () => {
    const s = reduceClaudeEvents([queued('q1', 'hello')]);
    expect(s.queued).toEqual([]);
    expect(s.turns).toEqual([{ id: 'user-q1', role: 'user', blocks: [{ kind: 'text', text: 'hello' }], uuid: 'q1', at: Date.parse('2026-09-10T16:21:34.000Z') }]);
    // The CLI is on it — the composer must not look idle until the first token.
    expect(s.thinking).toBe(true);
  });

  it('draws that turn once when the CLI echoes it, and the reply follows it', () => {
    const s = reduceClaudeEvents([
      queued('q1', 'hello'),
      { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-haiku-4-5-20251001', permissionMode: 'default' },
      echo('q1', 'hello'),
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } },
    ]);
    expect(s.queued).toEqual([]);
    expect(s.turns.map((t) => [t.id, t.role])).toEqual([['user-q1', 'user'], ['m1', 'assistant']]);
  });

  it('is not in flight just because something is queued behind a turn that has since ended', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 6' } }] } },
      queued('q1', 'hello'),
      { type: 'result', subtype: 'success', is_error: false },
    ]);
    expect(s.queued.map((t) => t.id)).toEqual(['user-q1']);
    expect(s.thinking).toBe(false);
  });

  it('a second message sent while the first is still being taken up waits behind it', () => {
    const s = reduceClaudeEvents([queued('q1', 'one'), queued('q2', 'two')]);
    expect(s.turns.map((t) => t.id)).toEqual(['user-q1']);
    expect(s.queued.map((t) => t.id)).toEqual(['user-q2']);
  });

  it('becomes the conversation turn where the CLI put it when the echo arrives', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 6' } }] } },
      queued('q1', 'also say hello'),
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'first-done' }] } },
      echo('q1', 'also say hello'),
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'hello' }] } },
    ]);
    expect(s.queued).toEqual([]);
    expect(s.turns.map((t) => [t.id, t.role])).toEqual([['m1', 'assistant'], ['user-q1', 'user'], ['m2', 'assistant']]);
    expect(s.turns[1].blocks).toEqual([{ kind: 'text', text: 'also say hello' }]);
  });

  it('keeps two queued messages in the order they were sent and settles each by its own uuid', () => {
    let s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 6' } }] } },
      queued('q1', 'one'),
      queued('q2', 'two'),
    ]);
    expect(s.queued.map((t) => t.id)).toEqual(['user-q1', 'user-q2']);
    s = reduceClaudeEvent(s, echo('q1', 'one'));
    expect(s.queued.map((t) => t.id)).toEqual(['user-q2']);
    expect(s.turns.map((t) => t.id)).toEqual(['m1', 'user-q1']);
    s = reduceClaudeEvent(s, echo('q2', 'two'));
    expect(s.queued).toEqual([]);
    expect(s.turns.map((t) => t.id)).toEqual(['m1', 'user-q1', 'user-q2']);
  });

  it('carries a picture the same way a sent turn does', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 6' } }] } },
      {
        type: 'runhq:queued', uuid: 'q1',
        message: { role: 'user', content: [{ type: 'text', text: 'who?' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] },
      },
    ]);
    expect(s.queued[0].blocks).toEqual([
      { kind: 'text', text: 'who?' },
      { kind: 'image', mediaType: 'image/png', data: PNG, bytes: null },
    ]);
  });

  it('drops a message taken back into the composer (`runhq:withdrawn`), and only that one', () => {
    let s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 6' } }] } },
      queued('q1', 'one'),
      queued('q2', 'two'),
    ]);
    expect(s.queued.map(queuedTurnUuid)).toEqual(['q1', 'q2']);
    s = reduceClaudeEvent(s, { type: 'runhq:withdrawn', uuid: 'q1' });
    expect(s.queued.map((t) => t.id)).toEqual(['user-q2']);
    expect(s.turns.map((t) => t.id)).toEqual(['m1']);
    // Nothing queued under that uuid (a second viewer's replay, say): nothing changes.
    expect(reduceClaudeEvent(s, { type: 'runhq:withdrawn', uuid: 'q1' })).toBe(s);
  });

  it('renders an echo it was never told about as a plain user turn (typed elsewhere, or replayed history)', () => {
    const s = reduceClaudeEvents([echo('elsewhere', 'from a terminal')]);
    expect(s.queued).toEqual([]);
    expect(s.turns).toEqual([{ id: 'user-elsewhere', role: 'user', blocks: [{ kind: 'text', text: 'from a terminal' }], uuid: 'elsewhere' }]);
  });
});

describe('claude reducer — the CLI\'s own notifications', () => {
  // Background-task and Monitor events reach the conversation as plain user
  // records the CLI queues for itself (no flag, verified on 2.1.267): XML
  // envelopes nobody typed. They are status lines, not the person speaking.
  const stopped =
    '<task-notification>\n<task-id>b5gh07fpi</task-id>\n<tool-use-id>toolu_01</tool-use-id>\n<status>stopped</status>\n' +
    '<summary>No completion record was found for this background shell command from the previous session.</summary>\n' +
    '<note>Task ids beginning with "__orphan_summary" are internal scan markers, not tasks.</note>\n</task-notification>';
  const monitor =
    '<task-notification>\n<task-id>bnmy26kl0</task-id>\n<summary>Monitor event: "server image build"</summary>\n' +
    '<event>[Monitor timed out — re-arm if needed.]</event>\n</task-notification>';

  it('shows a background task\'s end as a status line, not as something the person said', () => {
    const s = reduceClaudeEvents([{ type: 'user', uuid: 'n1', message: { role: 'user', content: stopped } }]);
    expect(s.turns).toEqual([{ id: 'user-n1', role: 'notice', blocks: [{ kind: 'text', text: 'Background task stopped — No completion record was found for this background shell command from the previous session.' }] }]);
    // The CLI is now handling it, which is a turn like any other.
    expect(s.thinking).toBe(true);
  });

  it('shows a monitor event with what it reported', () => {
    const s = reduceClaudeEvents([{ type: 'user', uuid: 'n2', message: { role: 'user', content: monitor } }]);
    expect(s.turns[0]).toMatchObject({ role: 'notice', blocks: [{ kind: 'text', text: 'Monitor event: "server image build" — [Monitor timed out — re-arm if needed.]' }] });
  });

  it('lists several notifications delivered in one message as one line each', () => {
    const s = reduceClaudeEvents([{ type: 'user', uuid: 'n3', message: { role: 'user', content: `${stopped}\n${monitor}` } }]);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0].role).toBe('notice');
    expect(s.turns[0].blocks.map((b) => (b.kind === 'text' ? b.text : ''))).toEqual([
      'Background task stopped — No completion record was found for this background shell command from the previous session.',
      'Monitor event: "server image build" — [Monitor timed out — re-arm if needed.]',
    ]);
  });

  it('leaves a message that merely mentions the tag alone', () => {
    const s = reduceClaudeEvents([{ type: 'user', uuid: 'n4', message: { role: 'user', content: 'why does the chat show <task-notification> blobs?' } }]);
    expect(s.turns[0].role).toBe('user');
  });
});

describe('claude reducer — background work', () => {
  // Shapes captured live on 2.1.267: a `Bash` run in the background and an
  // `Agent` subagent. `background_tasks_changed` is the authoritative set; the
  // server stamps `runhqAt` on every event, which is when a task started.
  const changed = (tasks: { task_id: string; task_type: string; description: string }[], runhqAt: number) =>
    ({ type: 'system', subtype: 'background_tasks_changed', tasks, runhqAt });

  it('lists a backgrounded command and a subagent from the moment they start', () => {
    const s = reduceClaudeEvents([
      changed([{ task_id: 'bufyk0eqr', task_type: 'local_bash', description: 'Background task with 4 second delay' }], 1000),
      { type: 'system', subtype: 'task_started', task_id: 'bufyk0eqr', tool_use_id: 't1', description: 'Background task with 4 second delay', is_backgrounded: true, task_type: 'local_bash', runhqAt: 1001 },
      changed([
        { task_id: 'bufyk0eqr', task_type: 'local_bash', description: 'Background task with 4 second delay' },
        { task_id: 'ab48b39256a478b61', task_type: 'local_agent', description: 'count files' },
      ], 1600),
    ]);
    expect(s.backgroundTasks).toEqual([
      { id: 'bufyk0eqr', kind: 'command', description: 'Background task with 4 second delay', activity: null, startedAt: 1000 },
      { id: 'ab48b39256a478b61', kind: 'agent', description: 'count files', activity: null, startedAt: 1600 },
    ]);
  });

  it('shows what a subagent is doing right now', () => {
    const s = reduceClaudeEvents([
      changed([{ task_id: 'ab48', task_type: 'local_agent', description: 'count files' }], 1600),
      { type: 'system', subtype: 'task_progress', task_id: 'ab48', tool_use_id: 't2', description: 'Running ls /tmp | wc -l', subagent_type: 'Explore', last_tool_name: 'Bash', runhqAt: 1700 },
    ]);
    expect(s.backgroundTasks[0]).toMatchObject({ activity: 'Running ls /tmp | wc -l', startedAt: 1600 });
  });

  it('drops a task the moment the CLI no longer lists it, and keeps the others\' start times', () => {
    let s = reduceClaudeEvents([
      changed([{ task_id: 'a', task_type: 'local_bash', description: 'A' }, { task_id: 'b', task_type: 'local_agent', description: 'B' }], 1000),
    ]);
    s = reduceClaudeEvent(s, changed([{ task_id: 'a', task_type: 'local_bash', description: 'A' }], 5000));
    expect(s.backgroundTasks).toEqual([{ id: 'a', kind: 'command', description: 'A', activity: null, startedAt: 1000 }]);
    s = reduceClaudeEvent(s, changed([], 6000));
    expect(s.backgroundTasks).toEqual([]);
  });

  it('has no background work once the process is gone', () => {
    const s = reduceClaudeEvents([
      changed([{ task_id: 'a', task_type: 'local_bash', description: 'A' }], 1000),
      { type: 'runhq:exited', code: 1 },
    ]);
    expect(s.backgroundTasks).toEqual([]);
  });

  it('does not draw a subagent\'s own turns as the conversation', () => {
    // A subagent's assistant/user events carry `parent_tool_use_id`; they
    // belong under the Agent card's task, not in the main thread — the
    // terminal does not interleave them either.
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tA', name: 'Agent', input: { description: 'count files' } }] } },
      { type: 'assistant', parent_tool_use_id: 'tA', subagent_type: 'Explore', message: { id: 'm2', content: [{ type: 'tool_use', id: 'tB', name: 'Bash', input: { command: 'ls | wc -l' } }] } },
      { type: 'user', parent_tool_use_id: 'tA', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tB', content: '1' }] } },
      { type: 'assistant', parent_tool_use_id: 'tA', subagent_type: 'Explore', message: { id: 'm3', content: [{ type: 'text', text: '1' }] } },
    ]);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0].id).toBe('m1');
  });

  it('still shows a question a subagent asks — the person has to answer it', () => {
    // Codex review: the server announces `runhq:ask` for a subagent's
    // AskUserQuestion too; with its card folded away the composer would flip
    // into answer mode over nothing.
    const question = { type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Dark', description: '' }], multiSelect: false }] } };
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tA', name: 'Agent', input: { description: 'design' } }] } },
      { type: 'assistant', parent_tool_use_id: 'tA', subagent_type: 'Plan', message: { id: 'm2', content: [{ type: 'text', text: 'Let me ask.' }, question] } },
      { type: 'runhq:ask', toolUseId: 'q1', toolName: 'AskUserQuestion' },
    ]);
    expect(s.openAsks).toEqual(['q1']);
    const card = s.turns.flatMap((t) => t.blocks).find((b) => b.kind === 'tool' && b.tool.id === 'q1');
    expect(card).toBeTruthy();
    // …but not the subagent's prose around it.
    expect(s.turns.flatMap((t) => t.blocks).some((b) => b.kind === 'text' && b.text === 'Let me ask.')).toBe(false);

    // Its answer settles it like any other question.
    const after = reduceClaudeEvent(s, { type: 'user', parent_tool_use_id: 'tA', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q1', content: 'Dark' }] } });
    expect(after.openAsks).toEqual([]);
  });
});

describe('images in a user turn', () => {
  // The composer sends `{type:'image', source:{type:'base64',…}}` and the CLI
  // echoes that turn back verbatim (`--replay-user-messages`) and writes it to
  // the transcript verbatim — verified against claude 2.1.263. Both paths land
  // here, so the reducer is the only place the picture can be lost.
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('keeps the image alongside the text of a user turn', () => {
    const s = reduceClaudeEvents([
      {
        type: 'user',
        uuid: 'u-1',
        message: {
          content: [
            { type: 'text', text: 'who is this?' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
          ],
        },
      },
    ]);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0].role).toBe('user');
    expect(s.turns[0].blocks).toEqual([
      { kind: 'text', text: 'who is this?' },
      { kind: 'image', mediaType: 'image/png', data: PNG, bytes: null },
    ]);
  });

  it('renders a turn that is only an image', () => {
    const s = reduceClaudeEvents([
      {
        type: 'user',
        uuid: 'u-2',
        message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] },
      },
    ]);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0].blocks).toEqual([{ kind: 'image', mediaType: 'image/png', data: PNG, bytes: null }]);
    expect(s.thinking).toBe(true);
  });
});

describe('claude reducer — sign-in cases', () => {
  it('treats the CLI\'s "Not logged in" result as a sign-in case, like a 401', () => {
    const never = reduceClaudeEvents([{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Not logged in · Please run /login' }]);
    expect(never.authRequired).toBe(true);
    // The CLI's wording tells the user to run `/login`, which this surface
    // does not even accept — the panel says it properly, so the raw text is
    // dropped rather than echoed underneath it.
    expect(never.authMessage).toBeNull();
    expect(never.error).toBeNull();
    const expired = reduceClaudeEvents([{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Failed to authenticate. API Error: 401', api_error_status: 401 }]);
    expect(expired.authRequired).toBe(true);
    const other = reduceClaudeEvents([{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Prompt is too long' }]);
    expect(other.authRequired).toBe(false);
    expect(other.error).toBe('Prompt is too long');
  });
});

describe('a stale "Not logged in" in replayed history', () => {
  it('does not resurface as an error once the workspace has signed in', () => {
    // The CLI files this failure into the TRANSCRIPT as a synthetic assistant
    // message, so it replays on every open. A user who has since signed in was
    // greeted by a red "Not logged in · Please run /login" banner about a turn
    // that failed hours ago, with nothing to act on.
    const replayed = reduceClaudeEvents([
      { type: 'user', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', message: { id: 'm1', model: '<synthetic>', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } },
      { type: 'runhq:history' },
    ]);
    expect(replayed.error).toBeNull();
    expect(replayed.authRequired).toBe(false);
  });

  it('still surfaces other synthetic failures', () => {
    const other = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', model: '<synthetic>', content: [{ type: 'text', text: 'Prompt is too long' }] } },
    ]);
    expect(other.error).toBe('Prompt is too long');
  });
});

describe('every wording the CLI uses to demand a sign-in', () => {
  it('treats an EXPIRED login the same as never having signed in', () => {
    // "Login expired · Please run /login" did not match a rule keyed on "not
    // logged in", so it rendered as a red banner telling the user to run a
    // command this session rejects — and no sign-in panel was offered.
    const expired = reduceClaudeEvents([
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Login expired · Please run /login' },
    ]);
    expect(expired.authRequired).toBe(true);
    expect(expired.error).toBeNull();
    expect(expired.authMessage).toBeNull();
  });

  it('treats it the same when it arrives in replayed history', () => {
    const replayed = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'm1', model: '<synthetic>', content: [{ type: 'text', text: 'Login expired · Please run /login' }] } },
    ]);
    expect(replayed.error).toBeNull();
  });

  it('treats a login that expired and could not be refreshed as a sign-in case', () => {
    // Captured from claude 2.1.294 (expired access token, dead refresh token).
    // No request was sent, so the result has no 401 and no "/login" wording —
    // it rendered as a red banner with no way to sign in. The failure
    // message's `authentication_failed` tag is the signal.
    const text = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } },
      { type: 'assistant', message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, error: 'authentication_failed', is_api_error_message: true },
      { type: 'result', subtype: 'success', is_error: true, api_error_status: null, terminal_reason: 'api_error', result: text },
    ]);
    expect(s.authRequired).toBe(true);
    expect(s.authMessage).toBe(text);
    expect(s.turnAuthFailed).toBe(false);
  });

  it('shows it in the sign-in panel, not also as a banner the sign-in would leave behind', () => {
    const text = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } },
      { type: 'assistant', message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, error: 'authentication_failed', is_api_error_message: true },
      { type: 'result', subtype: 'success', is_error: true, api_error_status: null, terminal_reason: 'api_error', result: text },
    ]);
    expect(s.error).toBeNull();
  });

  it('leaves no banner when the conversation is reopened after the sign-in', () => {
    // The CLI files the refusal into the transcript, so the resumed process's
    // replay starts with it — and there is no `result` on file to raise the
    // panel. It rendered as a red "Failed to authenticate" over a chat that
    // was signed in and ready (reproduced on claude 2.1.299).
    const text = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'Build a todo app' }] } },
      { type: 'assistant', error: 'authentication_failed', message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] } },
      { type: 'runhq:history', trimmed: false },
    ]);
    expect(s.error).toBeNull();
    expect(s.authRequired).toBe(false);
  });

  it('does not carry the tag into a later, unrelated failure', () => {
    const s = reduceClaudeEvents([
      { type: 'assistant', message: { id: 'syn', model: '<synthetic>', content: [{ type: 'text', text: 'Failed to authenticate' }] }, error: 'authentication_failed' },
      { type: 'result', subtype: 'success', is_error: true, api_error_status: null, result: 'Failed to authenticate' },
      { type: 'runhq:auth_ok' },
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Prompt is too long' },
    ]);
    expect(s.authRequired).toBe(false);
    expect(s.error).toBe('Prompt is too long');
  });

  it('leaves an unrelated failure alone', () => {
    const other = reduceClaudeEvents([
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Prompt is too long' },
    ]);
    expect(other.authRequired).toBe(false);
    expect(other.error).toBe('Prompt is too long');
  });
});

describe('interactive questions', () => {
  const askEvent = { type: 'runhq:ask', toolUseId: 'toolu_q1', toolName: 'AskUserQuestion' };

  it('marks a question answerable, and unmarks it when it is resolved', () => {
    const open = reduceClaudeEvents([askEvent]);
    expect(open.openAsks).toEqual(['toolu_q1']);
    // A blocked turn is still in flight — the composer must not look idle.
    expect(open.thinking).toBe(true);
    const closed = reduceClaudeEvent(open, { type: 'runhq:ask_resolved', toolUseId: 'toolu_q1' });
    expect(closed.openAsks).toEqual([]);
  });

  it('holds more than one question at a time and resolves them independently', () => {
    const state = reduceClaudeEvents([askEvent, { type: 'runhq:ask', toolUseId: 'toolu_q2' }]);
    expect(state.openAsks).toEqual(['toolu_q1', 'toolu_q2']);
    expect(reduceClaudeEvent(state, { type: 'runhq:ask_resolved', toolUseId: 'toolu_q1' }).openAsks).toEqual(['toolu_q2']);
  });

  it('ignores a repeat of the same ask (a replay a client already applied)', () => {
    const state = reduceClaudeEvents([askEvent, askEvent]);
    expect(state.openAsks).toEqual(['toolu_q1']);
  });

  it('settles a question the moment its tool_result lands, not a beat earlier', () => {
    const state = reduceClaudeEvent(reduceClaudeEvents([askEvent]), {
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_q1',
          content: 'Your questions have been answered: "Colour?"="Blue".',
        }],
      },
    });
    expect(state.openAsks).toEqual([]);
  });

  it('leaves other questions open when one of them is answered', () => {
    const open = reduceClaudeEvents([askEvent, { type: 'runhq:ask', toolUseId: 'toolu_q2' }]);
    const state = reduceClaudeEvent(open, {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_q2', content: 'ok' }] },
    });
    expect(state.openAsks).toEqual(['toolu_q1']);
  });

  it('stops offering questions when the turn ends', () => {
    const state = reduceClaudeEvent(reduceClaudeEvents([askEvent]), { type: 'result', subtype: 'success' });
    expect(state.openAsks).toEqual([]);
  });

  it('stops offering questions when the process dies', () => {
    const state = reduceClaudeEvent(reduceClaudeEvents([askEvent]), { type: 'runhq:exited', code: 1 });
    expect(state.openAsks).toEqual([]);
  });

  it('never opens an ask without a tool_use id to hang it on', () => {
    expect(reduceClaudeEvents([{ type: 'runhq:ask' }]).openAsks).toEqual([]);
  });
});

describe('the coder behind the conversation', () => {
  it('is Claude until a session says otherwise; a Codex session says so, and its empty thread id is "none yet"', () => {
    expect(initialClaudeState.coder).toBe('claude');
    const codex = reduceClaudeEvent(initialClaudeState, { type: 'runhq:session', coder: 'codex', claudeSessionId: '', cwd: '/w', resumed: false, kind: 'process', terminalId: null });
    expect(codex.coder).toBe('codex');
    expect(codex.claudeSessionId).toBeNull();
    const named = reduceClaudeEvent(codex, { type: 'runhq:session', coder: 'codex', claudeSessionId: '0e000004-0000-7000-8000-000000000000', cwd: '/w', resumed: false, kind: 'process', terminalId: null });
    expect(named.claudeSessionId).toBe('0e000004-0000-7000-8000-000000000000');
    // An older server's session frame names no coder: Claude, as before.
    expect(reduceClaudeEvent(initialClaudeState, { type: 'runhq:session', claudeSessionId: 'sess-1', cwd: '/w', resumed: true }).coder).toBe('claude');
  });
});

describe('claude reducer — a tool call whose turn ended without its result', () => {
  // Reproduced on claude 2.1.300: the process was killed while a foreground
  // Bash ran, leaving a `tool_use` on file with no `tool_result`. A resume
  // seeds that history, and the CLI files its own "[Tool call interrupted…]"
  // result into the transcript only — never on the live stream. Nothing will
  // answer the call; drawing it as running says Claude is working when it is not.
  const dropped = [
    { type: 'user', uuid: 'u1', message: { content: 'check the page' } },
    { type: 'assistant', message: { id: 'm1', stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'done-1', name: 'Bash', input: { command: 'node a.js' } },
    ] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'done-1', content: 'ok' }] } },
    { type: 'assistant', message: { id: 'm2', stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'cut-1', name: 'Bash', input: { command: 'node b.js' } },
    ] } },
  ];
  const tool = (s: ReturnType<typeof reduceClaudeEvents>, id: string) =>
    s.turns.flatMap((t) => toolBlocks(t.blocks)).find((b) => b.tool.id === id)!.tool;

  it('is still running mid-turn', () => {
    expect(tool(reduceClaudeEvents(dropped), 'cut-1').interrupted).toBeUndefined();
  });

  it('is interrupted once seeded history closes with nothing in flight', () => {
    const s = reduceClaudeEvents([...dropped, { type: 'runhq:history', trimmed: false }]);
    expect(tool(s, 'cut-1').interrupted).toBe(true);
    // A call that got its answer is untouched.
    expect(tool(s, 'done-1').interrupted).toBeUndefined();
  });

  it('stays running when a mirror opens on a turn the terminal is still taking', () => {
    const s = reduceClaudeEvents([...dropped, { type: 'runhq:history', trimmed: false, inFlight: true }]);
    expect(tool(s, 'cut-1').interrupted).toBeUndefined();
  });

  it('is interrupted when the process exits, the turn ends, or the user interrupts', () => {
    expect(tool(reduceClaudeEvents([...dropped, { type: 'runhq:exited', code: null }]), 'cut-1').interrupted).toBe(true);
    expect(tool(reduceClaudeEvents([...dropped, { type: 'result', is_error: true, subtype: 'error_during_execution' }]), 'cut-1').interrupted).toBe(true);
    expect(tool(reduceClaudeEvents([...dropped, {
      type: 'user', uuid: 'u2', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
    }]), 'cut-1').interrupted).toBe(true);
  });

  it('takes a result that does arrive later — the reload path reads the CLI\'s own', () => {
    const s = reduceClaudeEvents([
      ...dropped,
      { type: 'runhq:history', trimmed: false },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cut-1', is_error: true, content: '[Tool call interrupted: the session ended]' }] } },
    ]);
    expect(tool(s, 'cut-1').result).toEqual({ content: '[Tool call interrupted: the session ended]', isError: true });
  });
});
