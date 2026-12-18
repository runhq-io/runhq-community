import { describe, it, expect, vi } from 'vitest';
import { CodexRpcClient, CodexRpcClosedError, CodexRpcError, CodexRpcTimeoutError, CodexUnsupportedRequestError, NO_RESPONSE } from './CodexRpcClient.js';

function harness(onRequest?: (method: string, params: unknown) => unknown) {
  const sent: Array<Record<string, unknown>> = [];
  const notifications: Array<{ method: string; params: unknown }> = [];
  const stray: string[] = [];
  const client = new CodexRpcClient((line) => { sent.push(JSON.parse(line)); }, {
    onNotification: (method, params) => notifications.push({ method, params }),
    onRequest: onRequest ? (method, params) => onRequest(method, params) : undefined,
    onStray: (line) => stray.push(line),
  });
  return { client, sent, notifications, stray };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('CodexRpcClient', () => {
  it('numbers its requests and settles each with the answer that carries its id — in any order', async () => {
    const { client, sent } = harness();
    const a = client.request('thread/start', { cwd: '/w' });
    const b = client.request('model/list');
    expect(sent).toEqual([{ id: 1, method: 'thread/start', params: { cwd: '/w' } }, { id: 2, method: 'model/list' }]);
    client.receive(JSON.stringify({ id: 2, result: { data: [] } }));
    client.receive(JSON.stringify({ id: 1, result: { thread: { id: 't' } } }));
    await expect(a).resolves.toEqual({ thread: { id: 't' } });
    await expect(b).resolves.toEqual({ data: [] });
    expect(client.pendingCount).toBe(0);
  });

  it("rejects with the server's own error, naming the method", async () => {
    const { client } = harness();
    const p = client.request('thread/resume', { threadId: 'gone' });
    client.receive(JSON.stringify({ id: 1, error: { code: -32600, message: 'no rollout found for thread id gone' } }));
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(CodexRpcError);
    expect(err).toMatchObject({ method: 'thread/resume', code: -32600, message: 'no rollout found for thread id gone' });
  });

  it('delivers notifications, and tells a server request (id + method) from one', () => {
    const { client, notifications, sent } = harness(() => ({ decision: 'accept' }));
    client.receive(JSON.stringify({ method: 'turn/started', params: { threadId: 't' } }));
    expect(notifications).toEqual([{ method: 'turn/started', params: { threadId: 't' } }]);
    client.receive(JSON.stringify({ id: 0, method: 'item/commandExecution/requestApproval', params: { itemId: 'i' } }));
    expect(notifications).toHaveLength(1);
    return flush().then(() => expect(sent).toEqual([{ id: 0, result: { decision: 'accept' } }]));
  });

  it("answers a server request with the handler's result once it resolves — the server's id 0 is an id", async () => {
    let release!: (v: unknown) => void;
    const { client, sent } = harness(() => new Promise((r) => { release = r; }));
    client.receive(JSON.stringify({ id: 0, method: 'item/fileChange/requestApproval', params: {} }));
    await flush();
    expect(sent).toEqual([]);
    release({ decision: 'decline' });
    await flush();
    expect(sent).toEqual([{ id: 0, result: { decision: 'decline' } }]);
  });

  it('never leaves a server request unanswered: no handler, an unsupported method and a throw all answer with an error', async () => {
    const none = harness();
    none.client.receive(JSON.stringify({ id: 7, method: 'item/tool/call', params: {} }));
    await flush();
    expect(none.sent).toEqual([{ id: 7, error: { code: -32601, message: '`item/tool/call` is not supported by this client' } }]);

    const picky = harness((method) => {
      if (method === 'attestation/generate') throw new CodexUnsupportedRequestError(method);
      throw new Error('boom');
    });
    picky.client.receive(JSON.stringify({ id: 'a', method: 'attestation/generate' }));
    picky.client.receive(JSON.stringify({ id: 'b', method: 'item/tool/requestUserInput' }));
    await flush();
    expect(picky.sent).toEqual([
      { id: 'a', error: { code: -32601, message: '`attestation/generate` is not supported by this client' } },
      { id: 'b', error: { code: -32603, message: 'boom' } },
    ]);
  });

  it('sends nothing for a request its handler says the server withdrew', async () => {
    const { client, sent } = harness(() => NO_RESPONSE);
    client.receive(JSON.stringify({ id: 3, method: 'item/commandExecution/requestApproval', params: {} }));
    await flush();
    expect(sent).toEqual([]);
  });

  it('reports a line that is not a message and keeps reading', async () => {
    const { client, stray, notifications } = harness();
    client.receive('WARN something on stdout');
    client.receive('[1,2]');
    client.receive('{"neither":"request nor answer"}');
    client.receive('   ');
    client.receive(JSON.stringify({ method: 'warning', params: {} }));
    expect(stray).toEqual(['WARN something on stdout', '[1,2]', '{"neither":"request nor answer"}']);
    expect(notifications).toHaveLength(1);
  });

  it('rejects everything still waiting when the connection closes, and refuses what comes after', async () => {
    const { client, sent } = harness();
    const a = client.request('turn/start', {});
    const b = client.request('turn/interrupt', {});
    client.close(new Error('codex exited (1)'));
    await expect(a).rejects.toBeInstanceOf(CodexRpcClosedError);
    await expect(b).rejects.toThrow('codex exited (1)');
    await expect(client.request('thread/start', {})).rejects.toBeInstanceOf(CodexRpcClosedError);
    client.notify('initialized');
    expect(sent).toHaveLength(2);
  });

  it('times a request out on its own clock, and ignores the answer that arrives after', async () => {
    vi.useFakeTimers();
    try {
      const { client } = harness();
      const p = client.request('turn/interrupt', {}, { timeoutMs: 5_000 });
      const settled = p.catch((e) => e);
      vi.advanceTimersByTime(5_000);
      expect(await settled).toBeInstanceOf(CodexRpcTimeoutError);
      expect(client.pendingCount).toBe(0);
      expect(() => client.receive(JSON.stringify({ id: 1, result: {} }))).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects the request when the line cannot be written', async () => {
    const client = new CodexRpcClient(() => { throw new Error('EPIPE'); }, { onNotification: () => undefined });
    await expect(client.request('initialize', {})).rejects.toThrow('EPIPE');
    expect(client.pendingCount).toBe(0);
  });
});
