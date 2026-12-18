import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexLoginService, parseLoginStatus, readCodexAccount, type CodexLoginProcess } from './CodexLoginService.js';

/**
 * The sign-in flow over a fake process that speaks exactly what `codex login
 * --device-auth` printed on codex-cli 0.159.0 (captured under a pipe, colours
 * and all), and a fake `login status` whose answer is the only thing success
 * is read from.
 */

const DEVICE_BANNER =
  '\nWelcome to Codex [v\u001b[90m0.159.0\u001b[0m]\n\u001b[90mOpenAI\'s command-line coding agent\u001b[0m\n\n';
const DEVICE_STEPS =
  'Follow these steps to sign in with ChatGPT using device code authorization:\n\n' +
  '1. Open this link in your browser and sign in to your account\n   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n\n' +
  '2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94m4OAU-UK68N\u001b[0m\n\n' +
  '\u001b[90mContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.\u001b[0m\n';

class FakeProcess implements CodexLoginProcess {
  killed: string | null = null;
  private dataCb: ((d: string) => void) | null = null;
  private exitCb: ((e: { exitCode: number | null }) => void) | null = null;
  onData(cb: (d: string) => void) { this.dataCb = cb; }
  onExit(cb: (e: { exitCode: number | null }) => void) { this.exitCb = cb; }
  kill(s?: string) { this.killed = s ?? 'SIGTERM'; }
  emit(d: string) { this.dataCb?.(d); }
  exit(code: number | null) { this.exitCb?.({ exitCode: code }); }
}

function service(opts: { status?: () => { output: string; exitCode: number }; withInput?: (args: string[], input: string) => { output: string; exitCode: number } } = {}) {
  const procs: FakeProcess[] = [];
  const spawnArgs: string[][] = [];
  const inputCalls: Array<{ args: string[]; input: string }> = [];
  const svc = new CodexLoginService({
    codexBin: 'codex',
    env: { HOME: '/h' },
    spawnLogin: (bin, args) => {
      expect(bin).toBe('codex');
      spawnArgs.push(args);
      const p = new FakeProcess();
      procs.push(p);
      return p;
    },
    runStatus: async () => opts.status?.() ?? { output: 'Not logged in\n', exitCode: 1 },
    runWithInput: async (bin, args, _env, input) => {
      expect(bin).toBe('codex');
      inputCalls.push({ args, input });
      return opts.withInput?.(args, input) ?? { output: 'Successfully logged in\n', exitCode: 0 };
    },
    readAccount: () => ({ email: 'me@example.com', planType: 'pro' }),
  });
  return { svc, procs, spawnArgs, inputCalls };
}

const tick = () => new Promise((r) => setTimeout(r, 2));

describe('parseLoginStatus', () => {
  it('reads each line the CLI prints, and fails closed on anything else', () => {
    expect(parseLoginStatus('Logged in using ChatGPT\n', 0)).toEqual({ loggedIn: true, authMode: 'chatgpt', email: null, planType: null, apiKeyHint: null });
    expect(parseLoginStatus('Logged in using an API key - sk-test-***56789\n', 0)).toMatchObject({ loggedIn: true, authMode: 'api_key', apiKeyHint: 'sk-test-***56789' });
    expect(parseLoginStatus('Not logged in\n', 1).loggedIn).toBe(false);
    // The PATH-alias warning a scratch CODEX_HOME provokes is noise, not the answer.
    expect(parseLoginStatus('WARNING: proceeding, even though we could not create PATH aliases: …\nLogged in using ChatGPT\n', 0).loggedIn).toBe(true);
    expect(parseLoginStatus('Logged in using something new\n', 0)).toMatchObject({ loggedIn: true, authMode: 'other' });
    // Words and exit code must agree.
    expect(parseLoginStatus('Logged in using ChatGPT\n', 1).loggedIn).toBe(false);
    expect(parseLoginStatus('Error checking login status: boom\n', 1).loggedIn).toBe(false);
    expect(parseLoginStatus('', 0).loggedIn).toBe(false);
  });
});

describe('readCodexAccount', () => {
  it('labels the account from the stored id_token claims, and says nothing when it cannot', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
    const claims = { email: 'me@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } };
    const idToken = `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: idToken } }));
    expect(readCodexAccount({ CODEX_HOME: home })).toEqual({ email: 'me@example.com', planType: 'plus' });
    fs.writeFileSync(path.join(home, 'auth.json'), '{not json');
    expect(readCodexAccount({ CODEX_HOME: home })).toEqual({ email: null, planType: null });
    expect(readCodexAccount({ CODEX_HOME: path.join(home, 'missing') })).toEqual({ email: null, planType: null });
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('CodexLoginService', () => {
  it('starts `codex login --device-auth` and surfaces the link and one-time code', async () => {
    const { svc, procs, spawnArgs } = service();
    const started = svc.start();
    expect(spawnArgs).toEqual([['login', '--device-auth']]);
    expect(svc.current()).toEqual({ phase: 'starting', method: 'chatgpt' });
    procs[0].emit(DEVICE_BANNER);
    // The link alone is not enough — the code is what the user types.
    procs[0].emit(DEVICE_STEPS.slice(0, DEVICE_STEPS.indexOf('2.')));
    expect(svc.current().phase).toBe('starting');
    procs[0].emit(DEVICE_STEPS.slice(DEVICE_STEPS.indexOf('2.')));
    const phase = await started;
    expect(phase).toMatchObject({ phase: 'awaiting-approval', method: 'chatgpt', url: 'https://auth.openai.com/codex/device', code: '4OAU-UK68N' });
    const expiresAt = phase.phase === 'awaiting-approval' ? phase.expiresAt : null;
    expect(expiresAt).toBeGreaterThan(Date.now() + 14 * 60_000);
  });

  it('reports done only once `login status` says so, with the account it is on', async () => {
    let loggedIn = false;
    const { svc, procs } = service({ status: () => (loggedIn ? { output: 'Logged in using ChatGPT\n', exitCode: 0 } : { output: 'Not logged in\n', exitCode: 1 }) });
    const started = svc.start();
    procs[0].emit(DEVICE_STEPS);
    await started;
    loggedIn = true;
    procs[0].emit('Successfully logged in\n');
    procs[0].exit(0);
    await tick();
    expect(svc.current()).toEqual({ phase: 'done', status: { loggedIn: true, authMode: 'chatgpt', email: 'me@example.com', planType: 'pro', apiKeyHint: null } });
  });

  it('never takes a clean exit as a sign-in — only the status counts', async () => {
    const { svc, procs } = service();
    const started = svc.start();
    procs[0].emit(DEVICE_STEPS);
    await started;
    procs[0].exit(0);
    await tick();
    expect(svc.current()).toEqual({ phase: 'failed', error: 'The sign-in did not complete' });
  });

  it('shows what the CLI said when the device sign-in fails', async () => {
    const { svc, procs } = service();
    const started = svc.start();
    procs[0].emit(DEVICE_STEPS);
    await started;
    procs[0].emit('Error logging in with device code: device code expired\n');
    procs[0].exit(1);
    await tick();
    expect(svc.current()).toEqual({ phase: 'failed', error: 'Error logging in with device code: device code expired' });
  });

  it('returns the sign-in under way instead of starting a second one', async () => {
    const { svc, procs, spawnArgs } = service();
    const first = svc.start();
    procs[0].emit(DEVICE_STEPS);
    await first;
    const again = await svc.start();
    expect(again.phase).toBe('awaiting-approval');
    expect(spawnArgs).toHaveLength(1);
  });

  it('cancels by killing the process; its late exit does not undo the cancel', async () => {
    const { svc, procs } = service({ status: () => ({ output: 'Logged in using ChatGPT\n', exitCode: 0 }) });
    const started = svc.start();
    procs[0].emit(DEVICE_STEPS);
    await started;
    expect(svc.cancel()).toEqual({ phase: 'idle' });
    expect(procs[0].killed).toBe('SIGTERM');
    procs[0].exit(null);
    await tick();
    expect(svc.current()).toEqual({ phase: 'idle' });
  });

  it('gives up on a code nobody approves', async () => {
    const svc = new CodexLoginService({
      spawnLogin: () => new FakeProcess(),
      runStatus: async () => ({ output: 'Not logged in', exitCode: 1 }),
      timeoutMs: 5,
    });
    void svc.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(svc.current()).toEqual({ phase: 'failed', error: 'The sign-in code expired before it was approved' });
  });

  it('says so when the CLI cannot be started', async () => {
    const svc = new CodexLoginService({ spawnLogin: () => { throw new Error('ENOENT'); } });
    expect(await svc.start()).toEqual({ phase: 'failed', error: 'Could not start `codex login --device-auth`: ENOENT' });
  });

  describe('API key', () => {
    it('passes the key on stdin, never argv, and reads the result from status', async () => {
      const { svc, inputCalls } = service({ status: () => ({ output: 'Logged in using an API key - sk-proj-***abcde\n', exitCode: 0 }) });
      const phase = await svc.signInWithApiKey('  sk-proj-secret-abcde  ');
      expect(inputCalls).toEqual([{ args: ['login', '--with-api-key'], input: 'sk-proj-secret-abcde\n' }]);
      expect(phase).toEqual({ phase: 'done', status: { loggedIn: true, authMode: 'api_key', email: null, planType: null, apiKeyHint: 'sk-proj-***abcde' } });
    });

    it('refuses a key that is empty or spans lines without running anything', async () => {
      const { svc, inputCalls } = service();
      expect(await svc.signInWithApiKey('   ')).toEqual({ phase: 'failed', error: 'Paste the whole API key, on one line' });
      expect(await svc.signInWithApiKey('sk-a\nsk-b')).toMatchObject({ phase: 'failed' });
      expect(inputCalls).toHaveLength(0);
    });

    it('shows what the CLI said when it refuses the key', async () => {
      const { svc } = service({ withInput: () => ({ output: 'Reading API key from stdin...\nError: failed to save API key\n', exitCode: 1 }) });
      expect(await svc.signInWithApiKey('sk-x')).toEqual({ phase: 'failed', error: 'Error: failed to save API key' });
    });

    it('drops a device-code sign-in still waiting — the user chose the other account type', async () => {
      const { svc, procs } = service({ status: () => ({ output: 'Logged in using an API key - sk-***1\n', exitCode: 0 }) });
      const started = svc.start();
      procs[0].emit(DEVICE_STEPS);
      await started;
      const phase = await svc.signInWithApiKey('sk-1');
      expect(procs[0].killed).toBe('SIGTERM');
      expect(phase.phase).toBe('done');
    });
  });

  describe('signOut', () => {
    it('runs `codex logout` and reports signed out only when status agrees', async () => {
      let loggedIn = true;
      const { svc, inputCalls } = service({
        status: () => (loggedIn ? { output: 'Logged in using ChatGPT', exitCode: 0 } : { output: 'Not logged in', exitCode: 1 }),
        withInput: () => { loggedIn = false; return { output: 'Successfully logged out', exitCode: 0 }; },
      });
      const result = await svc.signOut();
      expect(inputCalls.map((c) => c.args)).toEqual([['logout']]);
      expect(result).toEqual({ signedOut: true, status: { loggedIn: false, authMode: null, email: null, planType: null, apiKeyHint: null } });
    });

    it('does not believe `codex logout` when the workspace is still signed in', async () => {
      const { svc } = service({ status: () => ({ output: 'Logged in using ChatGPT', exitCode: 0 }) });
      const result = await svc.signOut();
      expect(result.signedOut).toBe(false);
      expect(result.error).toBe('`codex logout` reported success, but the workspace is still signed in');
    });

    it('drops a sign-in in flight before signing out', async () => {
      const { svc, procs } = service();
      const started = svc.start();
      procs[0].emit(DEVICE_STEPS);
      await started;
      await svc.signOut();
      expect(procs[0].killed).toBe('SIGTERM');
      expect(svc.current()).toEqual({ phase: 'idle' });
    });
  });
});
