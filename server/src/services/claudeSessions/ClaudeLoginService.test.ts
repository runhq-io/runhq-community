import { describe, it, expect } from 'vitest';
import { ClaudeLoginService, parseAuthStatus, type LoginPty } from './ClaudeLoginService.js';

/**
 * The sign-in flow over a fake pty that speaks exactly what `claude auth
 * login` printed on 2.1.266 (captured under a real pty), and a fake
 * `auth status` whose answer is the only thing success is read from.
 */

const URL = 'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c&response_type=code&state=abc';
const CONSOLE_URL = 'https://platform.claude.com/oauth/authorize?code=true&client_id=9d1c&response_type=code&state=abc';
const BANNER = `Opening browser to sign in…\nIf the browser didn't open, visit: ${URL}\nPaste code here if prompted > `;
const CONSOLE_BANNER = BANNER.replace(URL, CONSOLE_URL);

class FakePty implements LoginPty {
  pid = 77;
  written: string[] = [];
  killed: string | null = null;
  private dataCb: ((d: string) => void) | null = null;
  private exitCb: ((e: { exitCode: number }) => void) | null = null;
  onData(cb: (d: string) => void) { this.dataCb = cb; }
  onExit(cb: (e: { exitCode: number }) => void) { this.exitCb = cb; }
  write(d: string) { this.written.push(d); }
  kill(s?: string) { this.killed = s ?? 'SIGTERM'; }
  emit(d: string) { this.dataCb?.(d); }
  exit(code: number) { this.exitCb?.({ exitCode: code }); }
}

function service(opts: { loggedIn?: () => boolean; statusJson?: () => string; logout?: () => Promise<string> } = {}) {
  const ptys: FakePty[] = [];
  const spawnArgs: string[][] = [];
  const statusCalls: number[] = [];
  const logoutArgs: NodeJS.ProcessEnv[] = [];
  const svc = new ClaudeLoginService({
    claudeBin: 'claude',
    env: { HOME: '/h', ANTHROPIC_API_KEY: 'must-not-leak' },
    spawnPty: (bin, args, env) => {
      expect(bin).toBe('claude');
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      spawnArgs.push(args);
      const p = new FakePty();
      ptys.push(p);
      return p;
    },
    runStatus: async () => {
      statusCalls.push(1);
      return opts.statusJson?.() ?? JSON.stringify({ loggedIn: opts.loggedIn?.() ?? false, authMethod: 'claude.ai', email: 'me@x' });
    },
    runLogout: async (bin, env) => {
      expect(bin).toBe('claude');
      // The sign-out must remove the *user's* login, so it runs in the same
      // sanitised environment the sign-in does.
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      logoutArgs.push(env);
      return (await opts.logout?.()) ?? 'Successfully logged out from your Anthropic account.';
    },
  });
  return { svc, ptys, spawnArgs, statusCalls, logoutArgs };
}

const tick = () => new Promise((r) => setTimeout(r, 2));

describe('parseAuthStatus', () => {
  it('reads the documented JSON and fails closed on anything else', () => {
    expect(parseAuthStatus('{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"a@b","subscriptionType":"max"}')).toEqual({ loggedIn: true, authMethod: 'claude.ai', email: 'a@b', subscriptionType: 'max', apiKeySource: null, apiProvider: 'firstParty' });
    // After `auth login --console` the CLI holds a Console-managed API key; `apiKeySource` is what says so.
    expect(parseAuthStatus('{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","apiKeySource":"/login managed key","email":"a@b","subscriptionType":null}')).toMatchObject({ loggedIn: true, apiKeySource: '/login managed key', subscriptionType: null });
    expect(parseAuthStatus('{"loggedIn":false,"authMethod":"none"}').loggedIn).toBe(false);
    expect(parseAuthStatus('not json').loggedIn).toBe(false);
    expect(parseAuthStatus('{"something":"else"}').loggedIn).toBe(false);
  });
});

describe('ClaudeLoginService', () => {
  it('starts `claude auth login` in a pty and surfaces the link once the CLI asks for the code', async () => {
    const { svc, ptys, spawnArgs } = service();
    const started = svc.start();
    expect(spawnArgs).toEqual([['auth', 'login', '--claudeai']]);
    ptys[0].emit('Opening browser to sign in…\n');
    ptys[0].emit(`If the browser didn't open, visit: ${URL}\n`);
    ptys[0].emit('Paste code here if prompted > ');
    expect(await started).toEqual({ phase: 'awaiting-code', method: 'claudeai', url: URL, error: null });
  });

  it('signs in to an Anthropic Console account with --console: same flow, the Console link, and the account it leaves behind is reported', async () => {
    let signedIn = false;
    const { svc, ptys, spawnArgs } = service({
      statusJson: () => JSON.stringify(signedIn
        ? { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', apiKeySource: '/login managed key', email: 'dev@x', subscriptionType: null }
        : { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }),
    });
    const started = svc.start('console');
    expect(spawnArgs).toEqual([['auth', 'login', '--console']]);
    ptys[0].emit(CONSOLE_BANNER);
    expect(await started).toEqual({ phase: 'awaiting-code', method: 'console', url: CONSOLE_URL, error: null });
    expect(svc.submitCode('code')).toEqual({ phase: 'verifying', method: 'console', url: CONSOLE_URL });
    signedIn = true;
    ptys[0].exit(0);
    await tick();
    expect(svc.current()).toMatchObject({ phase: 'done', status: { loggedIn: true, apiKeySource: '/login managed key', subscriptionType: null } });
  });

  it('keeps the account type a sign-in was started with, and does not switch it under a flow already under way', async () => {
    const { svc, ptys, spawnArgs } = service();
    const started = svc.start('console');
    ptys[0].emit(CONSOLE_BANNER);
    await started;
    expect(await svc.start('claudeai')).toMatchObject({ phase: 'awaiting-code', method: 'console' });
    expect(spawnArgs).toHaveLength(1);
    svc.cancel();
    const again = svc.start('claudeai');
    expect(spawnArgs[1]).toEqual(['auth', 'login', '--claudeai']);
    ptys[1].emit(BANNER);
    expect(await again).toMatchObject({ phase: 'awaiting-code', method: 'claudeai', url: URL });
  });

  it('strips terminal control sequences before reading the link', async () => {
    const { svc, ptys } = service();
    const started = svc.start();
    const esc = String.fromCharCode(27);
    ptys[0].emit(`${esc}[2J${esc}[?25lOpening browser…\n${esc}[0mIf the browser didn't open, visit: ${URL}\r\nPaste code here if prompted > `);
    expect(await started).toEqual({ phase: 'awaiting-code', method: 'claudeai', url: URL, error: null });
  });

  it('pastes the code, comes back to the same link on "Invalid code", and succeeds only when auth status says so', async () => {
    let loggedIn = false;
    const { svc, ptys, statusCalls } = service({ loggedIn: () => loggedIn });
    const started = svc.start();
    ptys[0].emit(BANNER);
    await started;

    expect(svc.submitCode('  wrong-code  ').phase).toBe('verifying');
    expect(ptys[0].written).toEqual(['wrong-code\r']);
    ptys[0].emit('Invalid code. Please make sure the full code was copied.\nPaste code here if prompted > ');
    expect(svc.current()).toEqual({ phase: 'awaiting-code', method: 'claudeai', url: URL, error: 'Invalid code. Please make sure the full code was copied.' });

    svc.submitCode('right-code');
    loggedIn = true;
    ptys[0].exit(0);
    await tick();
    expect(svc.current()).toMatchObject({ phase: 'done', status: { loggedIn: true, email: 'me@x' } });
    expect(statusCalls.length).toBeGreaterThan(0);
  });

  it('reports a failure when the process ends without a login, whatever its exit code said', async () => {
    const { svc, ptys } = service();
    const started = svc.start();
    ptys[0].emit(BANNER);
    await started;
    ptys[0].exit(0);
    await tick();
    expect(svc.current()).toEqual({ phase: 'failed', error: 'The sign-in did not complete' });
  });

  it('refuses a multi-line paste and can be cancelled', async () => {
    const { svc, ptys } = service();
    const started = svc.start();
    ptys[0].emit(BANNER);
    await started;
    expect(svc.submitCode('a\nb')).toMatchObject({ phase: 'awaiting-code', error: 'Paste the whole code, on one line' });
    expect(ptys[0].written).toEqual([]);
    expect(svc.cancel()).toEqual({ phase: 'idle' });
    expect(ptys[0].killed).toBe('SIGTERM');
  });

  it('a cancelled sign-in stays cancelled even if the workspace is signed in by the time its pty exits', async () => {
    const { svc, ptys } = service({ loggedIn: () => true });
    const started = svc.start();
    ptys[0].emit(BANNER);
    await started;
    expect(svc.cancel()).toEqual({ phase: 'idle' });
    ptys[0].exit(0); // the killed process reports its exit late
    await tick();
    expect(svc.current()).toEqual({ phase: 'idle' });
  });

  it('runs one sign-in at a time', async () => {
    const { svc, ptys } = service();
    const first = svc.start();
    ptys[0].emit(BANNER);
    await first;
    await svc.start();
    expect(ptys).toHaveLength(1);
  });
});

/**
 * Signing out. `claude auth logout` was probed on 2.1.266 (pipe and pty): no
 * prompt, no TTY needed, one success line, exit 0 — and the *same* line and
 * exit code when there was nothing to remove. So none of that is evidence, and
 * these tests hold the service to reading `auth status` instead.
 */
describe('ClaudeLoginService.signOut', () => {
  it('is believed only when `auth status` says the workspace is signed out', async () => {
    let loggedIn = true;
    const { svc, statusCalls, logoutArgs } = service({ loggedIn: () => loggedIn, logout: async () => { loggedIn = false; return 'Successfully logged out from your Anthropic account.'; } });
    const result = await svc.signOut();
    expect(logoutArgs).toHaveLength(1);
    expect(result.signedOut).toBe(true);
    expect(result.status.loggedIn).toBe(false);
    expect(result.error).toBeUndefined();
    expect(statusCalls).toHaveLength(1);
  });

  it('refuses to call a sign-out done when the CLI still reports a login, however cheerful its output', async () => {
    // The command prints "Successfully logged out…" unconditionally. Taking
    // that at face value would tell the user the shared credential is gone
    // when it is still on disk.
    const { svc } = service({ loggedIn: () => true });
    const result = await svc.signOut();
    expect(result.signedOut).toBe(false);
    expect(result.status.loggedIn).toBe(true);
    expect(result.error).toMatch(/still signed in/);
  });

  it('reports a command that could not run, and still asks the CLI what the truth is', async () => {
    const { svc, statusCalls } = service({ loggedIn: () => false, logout: async () => { throw new Error('claude: not found'); } });
    const result = await svc.signOut();
    // The command failed, but the workspace has no login either way — the
    // status is what decides, so this is a success.
    expect(result.signedOut).toBe(true);
    expect(statusCalls).toHaveLength(1);

    let loggedIn = true;
    const failing = service({ loggedIn: () => loggedIn, logout: async () => { throw new Error('claude: not found'); } });
    const failed = await failing.svc.signOut();
    expect(failed.signedOut).toBe(false);
    expect(failed.error).toContain('claude: not found');
    expect(loggedIn).toBe(true);
  });

  it('drops a sign-in still in flight, so it cannot land a credential after the sign-out', async () => {
    let loggedIn = true;
    const { svc, ptys } = service({ loggedIn: () => loggedIn, logout: async () => { loggedIn = false; return ''; } });
    void svc.start('claudeai');
    ptys[0].emit(BANNER);
    await tick();
    expect(svc.current().phase).toBe('awaiting-code');

    const result = await svc.signOut();
    expect(ptys[0].killed).toBe('SIGTERM');
    expect(result.signedOut).toBe(true);
    // The abandoned pty's late exit must not resurrect the flow.
    loggedIn = true;
    ptys[0].exit(0);
    await tick();
    expect(svc.current().phase).toBe('idle');
  });
});
