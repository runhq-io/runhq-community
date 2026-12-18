/**
 * The notifications here are shaped like the ones codex 0.174.0's app-server
 * sent on the dev box (bookkeeping fields trimmed).
 */
import { describe, expect, it } from 'vitest';
import { CodexAppServerMapper, CODEX_INTERRUPT_MARKER, fileChanges } from './CodexAppServerMapper.js';

const TURN = '01a250ce-0000-7000-8000-000000000001';
const started = (item: Record<string, unknown>) => ['item/started', { threadId: 't', turnId: TURN, item }] as const;
const completed = (item: Record<string, unknown>) => ['item/completed', { threadId: 't', turnId: TURN, item }] as const;

function content(event: Record<string, unknown>): Array<Record<string, unknown>> {
  return (event.message as { content: Array<Record<string, unknown>> }).content;
}

describe('CodexAppServerMapper — what shows in the conversation', () => {
  it('streams the reply as text deltas, then files it whole under the item\'s own id', () => {
    const mapper = new CodexAppServerMapper();
    expect(mapper.map('item/agentMessage/delta', { threadId: 't', turnId: TURN, itemId: 'msg_1', delta: 'Hel' })).toEqual({
      events: [{ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } } }],
      signals: [],
    });
    expect(mapper.map(...started({ type: 'agentMessage', id: 'msg_1', text: '' }))).toEqual({ events: [], signals: [] });
    expect(mapper.map(...completed({ type: 'agentMessage', id: 'msg_1', text: 'Hello' })).events).toEqual([
      { type: 'assistant', uuid: 'msg_1', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Hello' }] } },
    ]);
  });

  it('reasoning shows its summary as thinking; with no summary there is nothing to show', () => {
    const mapper = new CodexAppServerMapper();
    expect(mapper.map(...completed({ type: 'reasoning', id: 'rs_1', summary: ['Weighing options', ' ', 'Picking one'], content: [] })).events).toEqual([
      { type: 'assistant', uuid: 'rs_1', message: { id: 'rs_1', role: 'assistant', content: [{ type: 'thinking', thinking: 'Weighing options\n\nPicking one' }] } },
    ]);
    expect(mapper.map(...completed({ type: 'reasoning', id: 'rs_2', summary: [], content: [] })).events).toEqual([]);
  });

  it('a command is a Bash card opened when it starts and closed with its output', () => {
    const mapper = new CodexAppServerMapper();
    const item = { type: 'commandExecution', id: 'exec-1', command: "/bin/bash -lc 'ls'", cwd: '/w', processId: '77', status: 'inProgress', aggregatedOutput: null, exitCode: null };
    const open = mapper.map(...started(item));
    expect(open.events).toEqual([{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'exec-1', name: 'Bash', input: { command: "/bin/bash -lc 'ls'" } }] } }]);
    expect(open.signals).toEqual([{ kind: 'commandStarted', itemId: 'exec-1', turnId: TURN, command: "/bin/bash -lc 'ls'", cwd: '/w', processId: '77' }]);
    expect(mapper.map('item/commandExecution/outputDelta', { threadId: 't', turnId: TURN, itemId: 'exec-1', delta: 'a.ts\n' })).toEqual({ events: [], signals: [{ kind: 'commandOutput', itemId: 'exec-1', delta: 'a.ts\n' }] });
    const close = mapper.map(...completed({ ...item, status: 'completed', aggregatedOutput: 'a.ts\n', exitCode: 0 }));
    expect(close.events).toEqual([{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'exec-1', content: 'a.ts\n', is_error: false }] } }]);
    expect(close.signals).toEqual([{ kind: 'commandEnded', itemId: 'exec-1', exitCode: 0 }]);
  });

  it('a command that failed, or was not approved, closes as an error', () => {
    const mapper = new CodexAppServerMapper();
    const failed = mapper.map(...completed({ type: 'commandExecution', id: 'exec-2', command: 'false', status: 'failed', aggregatedOutput: 'boom', exitCode: 1 }));
    // Its start was never seen: the card is opened first, so the result has something to attach to.
    expect(failed.events.map((e) => content(e)[0])).toEqual([
      { type: 'tool_use', id: 'exec-2', name: 'Bash', input: { command: 'false' } },
      { type: 'tool_result', tool_use_id: 'exec-2', content: 'boom', is_error: true },
    ]);
    const declined = mapper.map(...completed({ type: 'commandExecution', id: 'exec-3', command: 'rm -rf x', status: 'declined', aggregatedOutput: null, exitCode: null }));
    expect(content(declined.events[1])[0]).toEqual({ type: 'tool_result', tool_use_id: 'exec-3', content: 'Not approved — the command did not run.', is_error: true });
  });

  it('a patch is a file_change card with each file\'s kind and diff', () => {
    const mapper = new CodexAppServerMapper();
    const changes = [
      { path: '/w/a.txt', kind: { type: 'add' }, diff: 'hi\n' },
      { path: '/w/b.txt', kind: { type: 'update', move_path: '/w/c.txt' }, diff: '@@ -1 +1 @@\n-x\n+y\n' },
    ];
    const open = mapper.map(...started({ type: 'fileChange', id: 'patch-1', changes, status: 'inProgress' }));
    expect(content(open.events[0])[0]).toEqual({
      type: 'tool_use', id: 'patch-1', name: 'file_change',
      input: { changes: [{ path: '/w/a.txt', kind: 'add', diff: 'hi\n' }, { path: '/w/b.txt', kind: 'update', diff: '@@ -1 +1 @@\n-x\n+y\n', movedTo: '/w/c.txt' }] },
    });
    const close = mapper.map(...completed({ type: 'fileChange', id: 'patch-1', changes, status: 'completed' }));
    expect(content(close.events[0])[0]).toEqual({ type: 'tool_result', tool_use_id: 'patch-1', content: 'add /w/a.txt\nupdate /w/b.txt → /w/c.txt', is_error: false });
    const declined = mapper.map(...completed({ type: 'fileChange', id: 'patch-2', changes, status: 'declined' }));
    expect(content(declined.events[1])[0]).toMatchObject({ content: 'Not approved — the files were not changed.', is_error: true });
    expect(fileChanges('nonsense')).toEqual([]);
  });

  it('an MCP call is named mcp__server__tool; its text content is the result, its error wins', () => {
    const mapper = new CodexAppServerMapper();
    const call = { type: 'mcpToolCall', id: 'mcp-1', server: 'runhq', tool: 'list_tasks', arguments: { status: 'open' }, status: 'inProgress', result: null, error: null };
    expect(content(mapper.map(...started(call)).events[0])[0]).toEqual({ type: 'tool_use', id: 'mcp-1', name: 'mcp__runhq__list_tasks', input: { status: 'open' } });
    expect(content(mapper.map(...completed({ ...call, status: 'completed', result: { content: [{ type: 'text', text: '[]' }], structuredContent: null } })).events[0])[0])
      .toEqual({ type: 'tool_result', tool_use_id: 'mcp-1', content: '[]', is_error: false });
    const broken = mapper.map(...completed({ ...call, id: 'mcp-2', status: 'failed', error: { message: 'server gone' } }));
    expect(content(broken.events[1])[0]).toEqual({ type: 'tool_result', tool_use_id: 'mcp-2', content: 'server gone', is_error: true });
  });

  it('a web search, and any item kind not known here, is still a card — never a hole', () => {
    const mapper = new CodexAppServerMapper();
    expect(content(mapper.map(...started({ type: 'webSearch', id: 'ws-1', query: 'vitest', action: null, startedAtMs: 1 })).events[0])[0])
      .toEqual({ type: 'tool_use', id: 'ws-1', name: 'web_search', input: { query: 'vitest', action: null } });
    const unknown = mapper.map(...completed({ type: 'collabAgentToolCall', id: 'x-1', tool: 'spawnAgent', status: 'completed', startedAtMs: 1, completedAtMs: 2 }));
    expect(unknown.events.map((e) => content(e)[0])).toEqual([
      { type: 'tool_use', id: 'x-1', name: 'collab_agent_tool_call', input: { tool: 'spawnAgent', status: 'completed' } },
      { type: 'tool_result', tool_use_id: 'x-1', content: JSON.stringify({ tool: 'spawnAgent', status: 'completed' }), is_error: false },
    ]);
  });

  it('a plan update is one finished TodoWrite call each time it is posted', () => {
    const mapper = new CodexAppServerMapper();
    const first = mapper.map('turn/plan/updated', { threadId: 't', turnId: TURN, explanation: 'Start small', plan: [{ step: 'Read', status: 'inProgress' }, { step: 'Write', status: 'pending' }] });
    expect(first.events.map((e) => content(e)[0])).toEqual([
      {
        type: 'tool_use', id: `plan-${TURN}-0`, name: 'TodoWrite',
        input: { todos: [{ content: 'Read', status: 'in_progress', activeForm: 'Read' }, { content: 'Write', status: 'pending', activeForm: 'Write' }], explanation: 'Start small' },
      },
      { type: 'tool_result', tool_use_id: `plan-${TURN}-0`, content: 'Plan updated', is_error: false },
    ]);
    expect(first.signals).toEqual([{ kind: 'plan', plan: { turnId: TURN, explanation: 'Start small', steps: [{ step: 'Read', status: 'in_progress' }, { step: 'Write', status: 'pending' }] } }]);
    const second = mapper.map('turn/plan/updated', { threadId: 't', turnId: TURN, explanation: null, plan: [{ step: 'Read', status: 'completed' }, { step: 'Write', status: 'inProgress' }] });
    expect(content(second.events[0])[0]).toMatchObject({ id: `plan-${TURN}-1`, input: { todos: [{ content: 'Read', status: 'completed' }, { content: 'Write', status: 'in_progress' }] } });
  });

  it('a turn ends as a result: success, the interrupt marker, or the failure\'s own message', () => {
    const mapper = new CodexAppServerMapper();
    expect(mapper.map('turn/completed', { threadId: 't', turn: { id: TURN, status: 'completed', error: null } })).toEqual({
      events: [{ type: 'result', subtype: 'success', is_error: false }],
      signals: [{ kind: 'turnEnded', turnId: TURN, status: 'completed', error: null, unfinished: [] }],
    });
    expect(mapper.map('turn/completed', { threadId: 't', turn: { id: TURN, status: 'interrupted', error: null } }).events).toEqual([
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: CODEX_INTERRUPT_MARKER }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true },
    ]);
    const error = { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null };
    expect(mapper.map('turn/completed', { threadId: 't', turn: { id: TURN, status: 'failed', error } })).toEqual({
      events: [{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'You have hit your usage limit.' }],
      signals: [{ kind: 'turnEnded', turnId: TURN, status: 'failed', error, unfinished: [] }],
    });
    // Still running is not an end.
    expect(mapper.map('turn/completed', { threadId: 't', turn: { id: TURN, status: 'inProgress', error: null } })).toEqual({ events: [], signals: [] });
  });
});

describe('CodexAppServerMapper — a reply codex never finished', () => {
  // codex 0.174.0, interrupted mid-reply (Esc): the reply's deltas, then
  // `turn/completed` status=interrupted — never an `item/completed` for it.
  const MSG = 'msg_088eb10ce2d131bf016b16cd3c631487d0aa170f7a9e490595';
  const delta = (itemId: string, text: string) => ['item/agentMessage/delta', { threadId: 't', turnId: TURN, itemId, delta: text }] as const;
  const ended = (status: string, error: unknown = null) => ['turn/completed', { threadId: 't', turn: { id: TURN, status, error, items: [], itemsView: 'notLoaded' } }] as const;
  const replyOf = (itemId: string, text: string) => ({ type: 'assistant', uuid: itemId, message: { id: itemId, role: 'assistant', content: [{ type: 'text', text }] } });

  it('an interrupted turn files what was written of the reply, then the interrupt — the way Claude leaves a stopped reply', () => {
    const mapper = new CodexAppServerMapper();
    mapper.map(...started({ type: 'agentMessage', id: MSG, text: '', phase: 'final_answer' }));
    for (const piece of ['For', ' centuries', ', lighthouses', ' have'])
      mapper.map(...delta(MSG, piece));
    expect(mapper.map(...ended('interrupted'))).toEqual({
      events: [
        replyOf(MSG, 'For centuries, lighthouses have'),
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text: CODEX_INTERRUPT_MARKER }] } },
        { type: 'result', subtype: 'error_during_execution', is_error: true },
      ],
      signals: [{ kind: 'turnEnded', turnId: TURN, status: 'interrupted', error: null, unfinished: [{ itemId: MSG, text: 'For centuries, lighthouses have' }] }],
    });
    // Filed once: the turn is over.
    expect(mapper.map(...ended('interrupted')).events).toHaveLength(2);
  });

  it('a failed turn keeps its unfinished reply too, before the failure', () => {
    const mapper = new CodexAppServerMapper();
    mapper.map(...delta(MSG, 'Half a'));
    mapper.map(...delta(MSG, ' sentence'));
    const error = { message: 'stream disconnected before completion', codexErrorInfo: null, additionalDetails: null };
    const out = mapper.map(...ended('failed', error));
    expect(out.events).toEqual([replyOf(MSG, 'Half a sentence'), { type: 'result', subtype: 'error_during_execution', is_error: true, result: error.message }]);
    expect(out.signals).toEqual([{ kind: 'turnEnded', turnId: TURN, status: 'failed', error, unfinished: [{ itemId: MSG, text: 'Half a sentence' }] }]);
  });

  it('a reply codex completed is filed once, by its own item/completed, never again at the turn\'s end', () => {
    const mapper = new CodexAppServerMapper();
    mapper.map(...delta('msg_a', 'Done'));
    expect(mapper.map(...completed({ type: 'agentMessage', id: 'msg_a', text: 'Done.' })).events).toEqual([replyOf('msg_a', 'Done.')]);
    mapper.map(...delta('msg_b', 'And then'));
    expect(mapper.map(...ended('interrupted')).events[0]).toEqual(replyOf('msg_b', 'And then'));
    // A completed turn with nothing left open is just its end.
    mapper.map(...delta('msg_c', 'All'));
    mapper.map(...completed({ type: 'agentMessage', id: 'msg_c', text: 'All' }));
    expect(mapper.map(...ended('completed'))).toEqual({
      events: [{ type: 'result', subtype: 'success', is_error: false }],
      signals: [{ kind: 'turnEnded', turnId: TURN, status: 'completed', error: null, unfinished: [] }],
    });
  });

  it('closes what is open when the turn ends without codex saying so (its process died)', () => {
    const mapper = new CodexAppServerMapper();
    mapper.map(...delta(MSG, 'line one\nline two\n'));
    mapper.map(...delta(MSG, 'line three'));
    expect(mapper.closeUnfinished()).toEqual({ events: [replyOf(MSG, 'line one\nline two\nline three')], unfinished: [{ itemId: MSG, text: 'line one\nline two\nline three' }] });
    expect(mapper.closeUnfinished()).toEqual({ events: [], unfinished: [] });
  });

  it('keeps every line break the deltas carried (a poem stays twelve lines)', () => {
    // The 12-line poem codex 0.174.0 streamed, in the pieces it sent.
    const poem = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of the sea,`).join('\n');
    const mapper = new CodexAppServerMapper();
    const streamed: string[] = [];
    for (let i = 0; i < poem.length; i += 7) {
      const out = mapper.map(...delta(MSG, poem.slice(i, i + 7)));
      streamed.push((out.events[0] as any).event.delta.text);
    }
    expect(streamed.join('')).toBe(poem);
    expect((mapper.map(...ended('interrupted')).events[0] as any).message.content[0].text.split('\n')).toHaveLength(12);
  });
});

describe('CodexAppServerMapper — what the session acts on', () => {
  it('reports the turn starting and the message codex took up, under the id it was sent with', () => {
    const mapper = new CodexAppServerMapper();
    expect(mapper.map('turn/started', { threadId: 't', turn: { id: TURN, status: 'inProgress' } }).signals).toEqual([{ kind: 'turnStarted', turnId: TURN }]);
    expect(mapper.map(...started({ type: 'userMessage', id: 'u-1', clientId: 'm1', content: [{ type: 'text', text: 'fix it' }] }))).toEqual({ events: [], signals: [] });
    expect(mapper.map(...completed({ type: 'userMessage', id: 'u-1', clientId: 'm1', content: [{ type: 'text', text: 'fix it' }, { type: 'localImage', path: '/tmp/a.png' }] }))).toEqual({
      events: [],
      signals: [{ kind: 'userMessage', turnId: TURN, itemId: 'u-1', clientId: 'm1', text: 'fix it' }],
    });
  });

  it('a retried API error is a signal, not the turn\'s end; a final one is left to turn/completed', () => {
    const mapper = new CodexAppServerMapper();
    const error = { message: 'Reconnecting... 1/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: null };
    expect(mapper.map('error', { threadId: 't', turnId: TURN, willRetry: true, error })).toEqual({ events: [], signals: [{ kind: 'retrying', turnId: TURN, error }] });
    expect(mapper.map('error', { threadId: 't', turnId: TURN, willRetry: false, error })).toEqual({ events: [], signals: [] });
  });

  it('passes on token use, limits, the goal, a withdrawn request and a revert', () => {
    const mapper = new CodexAppServerMapper();
    const tokenUsage = { total: { totalTokens: 10 }, last: { totalTokens: 10 }, modelContextWindow: 100 };
    expect(mapper.map('thread/tokenUsage/updated', { threadId: 't', turnId: TURN, tokenUsage }).signals).toEqual([{ kind: 'tokenUsage', usage: tokenUsage }]);
    const rateLimits = { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1 }, secondary: null };
    expect(mapper.map('account/rateLimits/updated', { rateLimits }).signals).toEqual([{ kind: 'rateLimits', rateLimits }]);
    const goal = { threadId: 't', objective: 'ship it', status: 'active' };
    expect(mapper.map('thread/goal/updated', { threadId: 't', goal }).signals).toEqual([{ kind: 'goal', goal }]);
    expect(mapper.map('thread/goal/cleared', { threadId: 't' }).signals).toEqual([{ kind: 'goal', goal: null }]);
    expect(mapper.map('serverRequest/resolved', { threadId: 't', requestId: 0 }).signals).toEqual([{ kind: 'requestResolved', requestId: 0 }]);
    expect(mapper.map('thread/reverted', { threadId: 't' }).signals).toEqual([{ kind: 'reverted' }]);
  });

  it('ignores what it does not know, and anything malformed', () => {
    const mapper = new CodexAppServerMapper();
    for (const [method, params] of [
      ['thread/status/changed', { threadId: 't' }], ['mcpServer/startupStatus/updated', { name: 'x' }], ['turn/started', null], ['turn/started', { turn: {} }],
      ['item/started', { item: { type: 'agentMessage' } }], ['item/agentMessage/delta', { delta: '' }], ['turn/completed', {}],
    ] as const) expect(mapper.map(method, params)).toEqual({ events: [], signals: [] });
  });
});
