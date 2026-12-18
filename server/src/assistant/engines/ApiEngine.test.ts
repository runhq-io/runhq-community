import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ClaudeResponse, ContentBlock, Message } from '@runhq/server-runtime';
import type { AssistantTraceEvent } from '@runhq/server-protocol';
import { ApiEngine } from './ApiEngine.js';
import type { EngineTurn } from './AssistantEngine.js';

function textReply(text: string): ClaudeResponse {
  return { content: [{ type: 'text', text }], stop_reason: 'end_turn' };
}

function toolCall(id: string, name: string, input: Record<string, unknown>, text?: string): ClaudeResponse {
  return {
    content: [...(text ? [{ type: 'text' as const, text }] : []), { type: 'tool_use', id, name, input }],
    stop_reason: 'tool_use',
  };
}

function fakeModel(responses: ClaudeResponse[] | (() => ClaudeResponse)) {
  const calls: Array<{ system: string; messages: Message[]; tools: unknown[]; model?: string }> = [];
  const queue = Array.isArray(responses) ? [...responses] : null;
  return {
    calls,
    client: {
      callWithTools: async (params: { system: string; messages: Message[]; tools: unknown[]; model?: string }) => {
        calls.push({ system: params.system, messages: params.messages.map((m) => ({ ...m })), tools: params.tools, model: params.model });
        if (queue) {
          const next = queue.shift();
          if (!next) throw new Error('fake model: no more responses');
          return next;
        }
        return (responses as () => ClaudeResponse)();
      },
    },
  };
}

function turnWith(call: EngineTurn['call'], overrides: Partial<EngineTurn> = {}): EngineTurn & { emitted: AssistantTraceEvent[] } {
  const emitted: AssistantTraceEvent[] = [];
  return {
    turnId: 'turn1',
    system: 'You are the assistant.',
    messages: [{ role: 'user', content: 'what is open?' }],
    tools: [{ name: 'list_tasks', label: 'Reading tasks', annotations: { readOnlyHint: true }, description: 'tasks', input_schema: { type: 'object', properties: {} } }],
    call,
    emit: (event) => emitted.push(event),
    attachments: [],
    sessionId: null,
    rememberSession: () => {},
    cwd: null,
    signal: new AbortController().signal,
    emitted,
    ...overrides,
  };
}

describe('ApiEngine', () => {
  it('drives the model, runs each tool through turn.call, feeds the result back, and returns the final text', async () => {
    const model = fakeModel([toolCall('c1', 'list_tasks', {}), textReply('two tasks')]);
    const call = vi.fn().mockResolvedValue({ ok: true, result: { tasks: [] } });
    const engine = new ApiEngine({ model: model.client, modelId: 'claude-x', maxRounds: 8 });

    const { reply } = await engine.run(turnWith(call));

    expect(reply).toBe('two tasks');
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('list_tasks', {});
    expect(model.calls).toHaveLength(2);
    expect(model.calls[0]).toMatchObject({ system: 'You are the assistant.', model: 'claude-x' });
    expect(model.calls[0].tools).toHaveLength(1);
    const second = model.calls[1].messages;
    expect(second[second.length - 2]).toMatchObject({ role: 'assistant' });
    const last = second[second.length - 1];
    expect(last.role).toBe('user');
    const blocks = last.content as ContentBlock[];
    expect(blocks[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'c1', content: JSON.stringify({ tasks: [] }) });
    expect(blocks[0]).not.toHaveProperty('is_error');
  });

  it('hands the model only a tool\'s wire fields — label and annotations are UI metadata the API rejects', async () => {
    // Anthropic validates custom tools strictly: an unknown key is a 400
    // ("tools.1.custom.label: Extra inputs are not permitted") and the turn never starts.
    const model = fakeModel([textReply('ok')]);
    const engine = new ApiEngine({ model: model.client, modelId: 'claude-x', maxRounds: 8 });

    await engine.run(turnWith(vi.fn()));

    expect(model.calls[0].tools).toEqual([
      { name: 'list_tasks', description: 'tasks', input_schema: { type: 'object', properties: {} } },
    ]);
  });

  it('marks a failed call is_error for the model', async () => {
    const model = fakeModel([toolCall('c1', 'list_tasks', {}), textReply('could not read')]);
    const call = vi.fn().mockResolvedValue({ ok: false, result: { error: 'nope' } });
    const engine = new ApiEngine({ model: model.client, maxRounds: 8 });
    await engine.run(turnWith(call));
    const last = model.calls[1].messages.at(-1)!;
    expect((last.content as ContentBlock[])[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'c1', is_error: true });
  });

  it('stops after maxRounds tool rounds and says so', async () => {
    let n = 0;
    const model = fakeModel(() => toolCall(`c${n++}`, 'list_tasks', {}, n === 2 ? 'still looking' : undefined));
    const call = vi.fn().mockResolvedValue({ ok: true, result: { tasks: [] } });
    const engine = new ApiEngine({ model: model.client, maxRounds: 1 });

    const { reply } = await engine.run(turnWith(call));

    expect(reply).toMatch(/too many steps/);
    // Said before the over-cap tool request: work, drawn in the trace only.
    expect(reply).not.toContain('still looking');
    // One round of tools ran; the model's second, over-cap request did not.
    expect(call).toHaveBeenCalledTimes(1);
    expect(model.calls).toHaveLength(2);
  });

  it('returns an empty reply when the model ends with no text — the service decides what to say', async () => {
    const model = fakeModel([{ content: [], stop_reason: 'end_turn' }]);
    const engine = new ApiEngine({ model: model.client, maxRounds: 8 });
    expect(await engine.run(turnWith(vi.fn()))).toEqual({ reply: '' });
  });
});

describe('ApiEngine — the trace it emits', () => {
  it('emits each model response as an assistant message, each tool outcome as a user tool_result, then a result', async () => {
    const model = fakeModel([
      toolCall('c1', 'list_tasks', { projectId: 'p1' }, 'Let me look.'),
      textReply('two tasks'),
    ]);
    const call = vi.fn().mockResolvedValue({ ok: true, result: { tasks: [] } });
    const turn = turnWith(call);

    await new ApiEngine({ model: model.client, maxRounds: 8 }).run(turn);

    expect(turn.emitted.map((e) => e.type)).toEqual(['assistant', 'user', 'assistant', 'result']);
    // The assistant event carries the response's blocks as they are — the
    // same objects that went back to the model.
    expect(turn.emitted[0]).toEqual({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'c1', name: 'list_tasks', input: { projectId: 'p1' } }] },
    });
    expect(turn.emitted[1]).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: JSON.stringify({ tasks: [] }) }] },
    });
    expect(turn.emitted[2]).toEqual({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'two tasks' }] } });
    expect(turn.emitted[3]).toEqual({ type: 'result', subtype: 'success' });
  });

  it('marks a failed tool_result is_error in the trace, and the tool_use_id is the model\'s block id', async () => {
    const model = fakeModel([toolCall('blk_9', 'list_tasks', {}), textReply('no')]);
    const turn = turnWith(vi.fn().mockResolvedValue({ ok: false, result: { error: 'nope' } }));
    await new ApiEngine({ model: model.client, maxRounds: 8 }).run(turn);
    expect((turn.emitted[1].message as { content: ContentBlock[] }).content[0]).toEqual({
      type: 'tool_result', tool_use_id: 'blk_9', content: JSON.stringify({ error: 'nope' }), is_error: true,
    });
  });

  it('emits one user event per tool outcome when a response holds several calls — the room sees each land', async () => {
    const model = fakeModel([
      { content: [{ type: 'tool_use', id: 'a', name: 'list_tasks', input: {} }, { type: 'tool_use', id: 'b', name: 'list_tasks', input: {} }], stop_reason: 'tool_use' },
      textReply('done'),
    ]);
    const turn = turnWith(vi.fn().mockResolvedValue({ ok: true, result: 1 }));
    await new ApiEngine({ model: model.client, maxRounds: 8 }).run(turn);
    expect(turn.emitted.map((e) => e.type)).toEqual(['assistant', 'user', 'user', 'assistant', 'result']);
    expect((turn.emitted[1].message as { content: ContentBlock[] }).content[0].tool_use_id).toBe('a');
    expect((turn.emitted[2].message as { content: ContentBlock[] }).content[0].tool_use_id).toBe('b');
    // The model still gets the results as ONE user turn, as the API requires.
    expect((model.calls[1].messages.at(-1)!.content as ContentBlock[]).map((b) => b.tool_use_id)).toEqual(['a', 'b']);
  });

  it('closes the trace with a result on the round-cap path too', async () => {
    let n = 0;
    const model = fakeModel(() => toolCall(`c${n++}`, 'list_tasks', {}));
    const turn = turnWith(vi.fn().mockResolvedValue({ ok: true, result: null }));
    await new ApiEngine({ model: model.client, maxRounds: 1 }).run(turn);
    expect(turn.emitted.map((e) => e.type)).toEqual(['assistant', 'user', 'assistant', 'result']);
    expect(turn.emitted.at(-1)).toEqual({ type: 'result', subtype: 'success' });
  });
});

describe('ApiEngine — images', () => {
  it('appends the attachments to the last user message as base64 image blocks, leaving the handed-over messages untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'api-engine-images-'));
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      writeFileSync(join(dir, 'a.png'), png);
      writeFileSync(join(dir, 'b.jpg'), Buffer.from('jpegbytes'));
      const model = fakeModel([textReply('a cat and a dog')]);
      const messages: Message[] = [{ role: 'user', content: 'what is in these?' }];
      const turn = turnWith(vi.fn(), {
        messages,
        attachments: [{ path: join(dir, 'a.png'), mediaType: 'image/png' }, { path: join(dir, 'b.jpg'), mediaType: 'image/jpeg' }],
      });

      const { reply } = await new ApiEngine({ model: model.client, maxRounds: 8 }).run(turn);

      expect(reply).toBe('a cat and a dog');
      const sent = model.calls[0].messages;
      expect(sent).toHaveLength(1);
      expect(sent[0].role).toBe('user');
      expect(sent[0].content).toEqual([
        { type: 'text', text: 'what is in these?' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from('jpegbytes').toString('base64') } },
      ]);
      // The service's window is not mutated.
      expect(messages[0].content).toBe('what is in these?');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends to an already block-shaped last user message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'api-engine-images-'));
    try {
      writeFileSync(join(dir, 'a.webp'), Buffer.from('webp'));
      const model = fakeModel([textReply('ok')]);
      const turn = turnWith(vi.fn(), {
        messages: [
          { role: 'user', content: 'earlier' },
          { role: 'assistant', content: 'sure' },
          { role: 'user', content: [{ type: 'text', text: 'and this?' }] },
        ],
        attachments: [{ path: join(dir, 'a.webp'), mediaType: 'image/webp' }],
      });
      await new ApiEngine({ model: model.client, maxRounds: 8 }).run(turn);
      const sent = model.calls[0].messages;
      expect(sent[0].content).toBe('earlier');
      expect(sent[2].content).toEqual([
        { type: 'text', text: 'and this?' },
        { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: Buffer.from('webp').toString('base64') } },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
