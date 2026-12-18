import { describe, it, expect } from 'vitest';
import { CodexAppServer, CodexTooOldError, describeCodexExit, type CodexAppServerExit } from './CodexAppServer.js';
import { CodexRpcClosedError } from './CodexRpcClient.js';
import { FakeAppServer, fakeAppServerSpawn } from './fakeAppServer.js';
import { MIN_CODEX_APP_SERVER_VERSION } from './protocol.js';

const flush = () => new Promise((r) => setImmediate(r));

function start(configure?: (fake: FakeAppServer) => void, version?: string) {
  const fakes = fakeAppServerSpawn(configure, version);
  const starting = CodexAppServer.start({ command: 'codex', args: ['app-server'], cwd: '/w', env: { HOME: '/h' }, spawn: fakes.spawn, stopGraceMs: 20, startTimeoutMs: 200 });
  return { fakes, starting };
}

describe('CodexAppServer', () => {
  it('spawns the CLI, shakes hands as an experimental client, and reports the CLI version', async () => {
    const { fakes, starting } = start();
    const server = await starting;
    const fake = fakes.last();
    expect(fake.spawnedWith).toEqual({ command: 'codex', args: ['app-server'], cwd: '/w', env: { HOME: '/h' } });
    expect(fake.calls.map((c) => c.method)).toEqual(['initialize', 'initialized']);
    expect(fake.calls[0].params).toMatchObject({ clientInfo: { name: 'runhq' }, capabilities: { experimentalApi: true } });
    expect(server.version).toBe('0.174.0');
    expect(server.running).toBe(true);
    await server.stop();
  });

  it(`refuses a CLI older than ${MIN_CODEX_APP_SERVER_VERSION}, says how to update, and leaves no process behind`, async () => {
    const { fakes, starting } = start(undefined, '0.140.0');
    const err = await starting.catch((e) => e);
    expect(err).toBeInstanceOf(CodexTooOldError);
    expect(err.message).toContain('Codex 0.140.0 is too old');
    expect(err.message).toContain('npm install -g @openai/codex@latest');
    expect(fakes.last().exited).toBe(true);
  });

  it('accepts the minimum version itself', async () => {
    const { starting } = start(undefined, MIN_CODEX_APP_SERVER_VERSION);
    const server = await starting;
    expect(server.version).toBe(MIN_CODEX_APP_SERVER_VERSION);
    await server.stop();
  });

  it('fails the start with the reason the process gave when it dies before answering', async () => {
    const { starting } = start((fake) => {
      fake.respond('initialize', () => {
        fake.stderrWrite('\u001b[31mERROR\u001b[0m config.toml: invalid type at line 3\n');
        fake.exit(1);
        return new Promise(() => undefined);
      });
    });
    await expect(starting).rejects.toThrow('codex exited (1): ERROR config.toml: invalid type at line 3');
  });

  it('fails the start when the binary cannot be run', async () => {
    const { starting } = start((fake) => {
      fake.respond('initialize', () => { fake.fail(new Error('spawn codex ENOENT')); return new Promise(() => undefined); });
    });
    await expect(starting).rejects.toThrow('Could not run codex: spawn codex ENOENT');
  });

  it('times the handshake out and kills a process that never answers', async () => {
    const { fakes, starting } = start((fake) => { fake.respond('initialize', () => new Promise(() => undefined)); fake.exitOnEof = false; });
    await expect(starting).rejects.toThrow('did not answer `initialize`');
    expect(fakes.last().signals).toContain('SIGTERM');
  });

  it('carries requests, notifications and server requests once connected', async () => {
    const { fakes, starting } = start((fake) => fake.respond('thread/start', (params) => ({ thread: { id: 't1', path: null }, echoed: params })));
    const server = await starting;
    const seen: Array<[string, unknown]> = [];
    server.on('notification', (method, params) => seen.push([method, params]));
    server.setRequestHandler((method, params) => ({ decision: 'accept', method, params }));

    await expect(server.request('thread/start', { cwd: '/w' })).resolves.toEqual({ thread: { id: 't1', path: null }, echoed: { cwd: '/w' } });
    fakes.last().notify('turn/started', { threadId: 't1', turn: { id: 'u1' } });
    expect(seen).toEqual([['turn/started', { threadId: 't1', turn: { id: 'u1' } }]]);
    const answer = await fakes.last().ask('item/commandExecution/requestApproval', { itemId: 'i1' });
    expect(answer.result).toEqual({ decision: 'accept', method: 'item/commandExecution/requestApproval', params: { itemId: 'i1' } });
    await server.stop();
  });

  it('reads messages split across chunks and several in one', async () => {
    const { fakes, starting } = start();
    const server = await starting;
    const seen: string[] = [];
    server.on('notification', (method) => seen.push(method));
    const emit = (fakes.last() as unknown as { stdoutCb: (chunk: string) => void }).stdoutCb;
    emit('{"method":"a","params":{}}\n{"method":"b",');
    emit('"params":{}}\n{"method":"c","params":{}}');
    expect(seen).toEqual(['a', 'b']);
    emit('\n');
    expect(seen).toEqual(['a', 'b', 'c']);
    await server.stop();
  });

  it('a crash rejects what was waiting and is reported once, with stderr, as not requested', async () => {
    const { fakes, starting } = start();
    const server = await starting;
    const exits: CodexAppServerExit[] = [];
    server.on('exit', (exit) => exits.push(exit));
    const waiting = server.request('turn/start', {});
    fakes.last().stderrWrite('thread main panicked at core/src/session.rs\n');
    fakes.last().exit(101);
    await expect(waiting).rejects.toBeInstanceOf(CodexRpcClosedError);
    expect(exits).toEqual([{ code: 101, signal: null, stderr: 'thread main panicked at core/src/session.rs', requested: false, error: null }]);
    expect(server.running).toBe(false);
    await expect(server.request('thread/start', {})).rejects.toBeInstanceOf(CodexRpcClosedError);
    await expect(server.stop()).resolves.toBeUndefined();
  });

  it('stop closes stdin and resolves when the process has gone — requested, no signal needed', async () => {
    const { fakes, starting } = start();
    const server = await starting;
    const exits: CodexAppServerExit[] = [];
    server.on('exit', (exit) => exits.push(exit));
    await Promise.all([server.stop(), server.stop()]);
    expect(fakes.last().stdinEnded).toBe(true);
    expect(fakes.last().signals).toEqual([]);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatchObject({ code: 0, requested: true });
  });

  it('stop escalates to SIGTERM for a process that ignores EOF', async () => {
    const { fakes, starting } = start((fake) => { fake.exitOnEof = false; });
    const server = await starting;
    await server.stop();
    expect(fakes.last().signals).toEqual(['SIGTERM']);
  });

  it('keeps stray stdout for the diagnostic instead of choking on it', async () => {
    const { fakes, starting } = start();
    const server = await starting;
    const exits: CodexAppServerExit[] = [];
    server.on('exit', (exit) => exits.push(exit));
    (fakes.last() as unknown as { stdoutCb: (chunk: string) => void }).stdoutCb('not json at all\n');
    fakes.last().exit(2);
    await flush();
    expect(exits[0].stderr).toBe('not json at all');
  });
});

describe('describeCodexExit', () => {
  it('names the signal, the code, and the last stderr line', () => {
    expect(describeCodexExit({ code: null, signal: 'SIGKILL', stderr: '', error: null })).toBe('codex was killed (SIGKILL)');
    expect(describeCodexExit({ code: 1, signal: null, stderr: 'a\nb\n', error: null })).toBe('codex exited (1): b');
    expect(describeCodexExit({ code: null, signal: null, stderr: '', error: new Error('EACCES') })).toBe('Could not run codex: EACCES');
  });
});
