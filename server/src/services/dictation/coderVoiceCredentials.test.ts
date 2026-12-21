import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { CodexVoiceCredentials, codexAppServerAuthReader } from './coderVoiceCredentials.js';

const exp = 1_792_698_500;
const jwt = `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;

/**
 * A `codex app-server` that answers the way 0.159 does: replies by id, with
 * notifications interleaved. `replies` maps a method to its result (or error).
 */
function fakeAppServer(replies: Record<string, { result?: unknown; error?: { message: string } }>) {
  const requests: Array<{ id?: number; method: string; params?: unknown }> = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  let pending = '';
  child.stdin.on('data', (chunk: Buffer) => {
    pending += chunk.toString();
    let nl: number;
    while ((nl = pending.indexOf('\n')) >= 0) {
      const request = JSON.parse(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
      requests.push(request);
      if (typeof request.id !== 'number') continue;
      child.stdout.write(`${JSON.stringify({ method: 'remoteControl/status/changed', params: {} })}\n`);
      child.stdout.write(`${JSON.stringify({ id: request.id, ...replies[request.method] })}\n`);
    }
  });
  return { child: child as unknown as ChildProcessWithoutNullStreams, requests };
}

const CHATGPT = {
  initialize: { result: { userAgent: 'runhq/0.159.0' } },
  getAuthStatus: { result: { authMethod: 'chatgpt', authToken: jwt, requiresOpenaiAuth: true } },
  'account/read': { result: { account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: 'acct-1', backendOrigin: 'https://chatgpt.com' } } },
};

describe('codexAppServerAuthReader', () => {
  it('asks codex for a refreshed token and the account it belongs to, then stops it', async () => {
    const { child, requests } = fakeAppServer(CHATGPT);
    const spawnAppServer = vi.fn(() => child);
    const read = codexAppServerAuthReader({ codexBin: 'codex', env: { HOME: '/h' }, spawnAppServer });
    expect(await read()).toEqual({ accessToken: jwt, accountId: 'acct-1', backendOrigin: 'https://chatgpt.com', expiresAt: exp * 1000 });
    expect(spawnAppServer).toHaveBeenCalledWith('codex', { HOME: '/h' });
    expect(requests.map((r) => r.method)).toEqual(['initialize', 'initialized', 'getAuthStatus', 'account/read']);
    expect(requests.find((r) => r.method === 'getAuthStatus')?.params).toEqual({ includeToken: true, refreshToken: true });
    expect(child.kill).toHaveBeenCalled();
  });

  it('is null for an API-key sign-in — Codex voice runs on the ChatGPT plan', async () => {
    const { child } = fakeAppServer({ ...CHATGPT, getAuthStatus: { result: { authMethod: 'apikey', authToken: 'sk-…' } } });
    expect(await codexAppServerAuthReader({ codexBin: 'codex', env: {}, spawnAppServer: () => child })()).toBeNull();
  });

  it('fails loudly when codex refuses', async () => {
    const { child } = fakeAppServer({ ...CHATGPT, getAuthStatus: { error: { message: 'not logged in' } } });
    await expect(codexAppServerAuthReader({ codexBin: 'codex', env: {}, spawnAppServer: () => child })()).rejects.toThrow(/not logged in/);
  });

  it('fails when codex exits without answering', async () => {
    const { child } = fakeAppServer({});
    child.stdin.removeAllListeners('data');
    const reading = codexAppServerAuthReader({ codexBin: 'codex', env: {}, spawnAppServer: () => child })();
    child.emit('close', 1);
    await expect(reading).rejects.toThrow(/exited before answering/);
  });
});

describe('CodexVoiceCredentials', () => {
  const signedIn = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: jwt } });
  const credentials = (usesChatgptSignIn: boolean, readAuth = vi.fn(async () => ({ accessToken: jwt, accountId: 'acct-1', backendOrigin: 'https://chatgpt.com', expiresAt: null }))) => ({
    readAuth,
    creds: new CodexVoiceCredentials({ env: { CODEX_HOME: '/codex' }, readAuth, readFile: () => signedIn, usesChatgptSignIn: () => usesChatgptSignIn }),
  });

  it('offers Codex voice on a ChatGPT sign-in Codex runs on', async () => {
    const { creds } = credentials(true);
    expect(creds.has()).toBe(true);
    expect(await creds.auth()).toMatchObject({ accountId: 'acct-1' });
  });

  // The RunHQ pool: Codex runs on the gateway's provider and reports no sign-in,
  // though the auth.json from before the pool is still on disk.
  it('does not offer it while Codex runs on another provider, and does not ask codex', async () => {
    const { creds, readAuth } = credentials(false);
    expect(creds.has()).toBe(false);
    expect(await creds.auth()).toBeNull();
    expect(readAuth).not.toHaveBeenCalled();
  });
});
