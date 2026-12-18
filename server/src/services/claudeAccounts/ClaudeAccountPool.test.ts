import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClaudeAccountsSettings, ClaudeUsageWindow } from '@runhq/server-protocol';
import type { ClaudeLoginPhase } from '../claudeSessions/ClaudeLoginService.js';
import { ClaudeAccountPool, ClaudeAccountPoolError, type ClaudeCli, type ClaudeLoginFlow } from './ClaudeAccountPool.js';
import { ClaudeAccountVault } from './ClaudeAccountVault.js';
import type { AnthropicAccountApi, AnthropicResult, ClaudeAccountIdentity } from './anthropicAccountApi.js';
import { configDirLocation, readCredentialBytes, readOauthAccount, type ClaudeConfigLocation } from './claudeConfig.js';

const HOUR = 3_600_000;

/** A person with a Claude plan; their tokens are `tok-<who>-<n>`. */
const identity = (who: string): ClaudeAccountIdentity => ({
  accountUuid: `acc-${who}`,
  organizationUuid: `org-${who}`,
  email: `${who.toLowerCase()}@example.com`,
  displayName: who,
  organizationName: `${who}'s Organization`,
  organizationType: 'claude_max',
  rateLimitTier: 'default_claude_max_20x',
});

const windows = (session: number, weekly: number): ClaudeUsageWindow[] => [
  { kind: 'session', label: 'Session', percent: session, resetsAt: '2026-10-24T13:00:00Z' },
  { kind: 'weekly', label: 'Weekly', percent: weekly, resetsAt: '2026-10-28T23:00:00Z' },
];

interface World {
  root: string;
  live: ClaudeConfigLocation;
  vault: ClaudeAccountVault;
  clock: { t: number };
  usage: Record<string, ClaudeUsageWindow[]>;
  refusedTokens: Set<string>;
  /** Accounts whose usage endpoint answers 429 (Anthropic throttles it per account). */
  throttled: Set<string>;
  usageCalls: string[];
  statusCalls: string[];
  signOuts: string[];
  /** What `claude auth status` does in a dir — e.g. renew a token. */
  onStatus: (location: ClaudeConfigLocation) => void;
  /** `claude auth status` with no plan credential: is it logged in some other way (Console)? */
  liveLoggedInWithoutPlan: boolean;
  /** RunHQ pool is live: coders run on the gateway, not on the live slot. */
  gatewayLive: boolean;
  /** RunHQ pool is added here (live or not). */
  gatewayAdded: boolean;
  settings: ClaudeAccountsSettings;
  logs: string[];
  logins: FakeLogin[];
}

let world: World;
let pool: ClaudeAccountPool;

function credential(token: string, expiresAt: number): Buffer {
  return Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: `r-${token}`, expiresAt, subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } }));
}

function writeCredential(location: ClaudeConfigLocation, token: string, expiresAt = world.clock.t + 8 * HOUR): void {
  fs.mkdirSync(location.configDir, { recursive: true });
  const file = path.join(location.configDir, '.credentials.json');
  // Replaced by rename, as the CLI does — and with a distinct mtime, so the change is seen.
  fs.writeFileSync(`${file}.tmp`, credential(token, expiresAt));
  fs.renameSync(`${file}.tmp`, file);
}

function tokenIn(location: ClaudeConfigLocation): string | null {
  const bytes = readCredentialBytes(location);
  return bytes ? (JSON.parse(bytes.toString()) as { claudeAiOauth: { accessToken: string } }).claudeAiOauth.accessToken : null;
}

const who = (token: string) => token.split('-')[1];

class FakeLogin extends EventEmitter implements ClaudeLoginFlow {
  constructor(readonly location: ClaudeConfigLocation) {
    super();
  }
  async start(): Promise<ClaudeLoginPhase> {
    const phase: ClaudeLoginPhase = { phase: 'awaiting-code', method: 'claudeai', url: 'https://claude.com/cai/oauth/authorize?x', error: null };
    this.emit('change', phase);
    return phase;
  }
  /** The "code" names whose account the browser signed in to. */
  submitCode(code: string): ClaudeLoginPhase {
    const verifying: ClaudeLoginPhase = { phase: 'verifying', method: 'claudeai', url: 'https://claude.com/cai/oauth/authorize?x' };
    this.emit('change', verifying);
    writeCredential(this.location, `tok-${code}-login`);
    fs.writeFileSync(this.location.globalConfigPath, JSON.stringify({ oauthAccount: { accountUuid: `acc-${code}`, organizationUuid: `org-${code}`, emailAddress: identity(code).email, fromCli: true } }));
    queueMicrotask(() => this.emit('change', { phase: 'done', status: { loggedIn: true, authMethod: 'claude.ai', email: identity(code).email, subscriptionType: 'max', apiKeySource: null, apiProvider: 'firstParty' } }));
    return verifying;
  }
  cancel(): ClaudeLoginPhase {
    return { phase: 'idle' };
  }
}

function makePool(): ClaudeAccountPool {
  const api: AnthropicAccountApi = {
    async profile(token): Promise<AnthropicResult<ClaudeAccountIdentity>> {
      if (world.refusedTokens.has(token)) return { kind: 'unauthorized', status: 401 };
      return { kind: 'ok', value: identity(who(token)) };
    },
    async usage(token): Promise<AnthropicResult<ClaudeUsageWindow[]>> {
      world.usageCalls.push(token);
      if (world.refusedTokens.has(token)) return { kind: 'unauthorized', status: 401 };
      if (world.throttled.has(who(token))) return { kind: 'rate_limited', retryAfterMs: 0 };
      return { kind: 'ok', value: world.usage[who(token)] ?? windows(0, 0) };
    },
  };
  const cliFor = (location: ClaudeConfigLocation): ClaudeCli => ({
    async status() {
      world.statusCalls.push(location.configDir);
      world.onStatus(location);
      const loggedIn = tokenIn(location) !== null || (location.configDir === world.live.configDir && world.liveLoggedInWithoutPlan);
      return { loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none', email: null, subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' };
    },
    async signOut() {
      world.signOuts.push(location.configDir);
      fs.rmSync(path.join(location.configDir, '.credentials.json'), { force: true });
      return { signedOut: true, status: { loggedIn: false, authMethod: 'none', email: null, subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' } };
    },
  });
  return new ClaudeAccountPool({
    vault: world.vault,
    live: world.live,
    api,
    cliFor,
    loginFor: (location) => {
      const login = new FakeLogin(location);
      world.logins.push(login);
      return login;
    },
    settings: {
      get: () => world.settings,
      update: (input) => (world.settings = { ...world.settings, ...input }),
    },
    gateway: {
      isLive: () => world.gatewayLive,
      view: () => (world.gatewayAdded ? { added: true, live: world.gatewayLive, available: true, nextAvailableAt: null, declined: false } : null),
      use: () => {
        if (!world.gatewayAdded) throw new Error('RunHQ pool has not been added.');
        world.gatewayLive = true;
      },
      stopUsing: () => {
        world.gatewayLive = false;
      },
    },
    log: (level, message) => world.logs.push(`${level}: ${message}`),
    now: () => world.clock.t,
    timings: { tickMs: 1e9 },
  });
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

/** Sign an account in through the pool, as Settings › Claude accounts does. */
async function addAccount(name: string): Promise<string> {
  await pool.startAdd();
  pool.submitAddCode(name);
  await until(() => pool.snapshot().add.phase === 'done' || pool.snapshot().add.phase === 'failed');
  const add = pool.snapshot().add;
  if (add.phase !== 'done') throw new Error(`add failed: ${JSON.stringify(add)}`);
  return add.accountId;
}

const accountIdFor = (name: string) => pool.snapshot().accounts.find((a) => a.email === identity(name).email)!.id;
const liveEmail = () => pool.snapshot().accounts.find((a) => a.active)?.email ?? null;

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-pool-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  world = {
    root,
    live: { configDir: path.join(home, '.claude'), globalConfigPath: path.join(home, '.claude.json') },
    vault: new ClaudeAccountVault(path.join(root, 'data', 'claude-accounts')),
    clock: { t: Date.parse('2026-10-24T08:00:00Z') },
    usage: {},
    refusedTokens: new Set(),
    throttled: new Set(),
    usageCalls: [],
    statusCalls: [],
    signOuts: [],
    onStatus: () => undefined,
    liveLoggedInWithoutPlan: false,
    gatewayLive: false,
    gatewayAdded: true,
    settings: { autoSwitch: true, thresholdPercent: 99 },
    logs: [],
    logins: [],
  };
  fs.mkdirSync(path.join(root, 'data'));
  pool = makePool();
});

afterEach(() => {
  pool.stop();
  fs.rmSync(world.root, { recursive: true, force: true });
});

describe('ClaudeAccountPool — the live sign-in', () => {
  it('takes the workspace sign-in into the pool as the live account and measures it', async () => {
    writeCredential(world.live, 'tok-A-1');
    world.usage.A = windows(13, 88);
    await pool.start();

    const snap = pool.snapshot();
    expect(snap.accounts).toHaveLength(1);
    expect(snap.accounts[0]).toMatchObject({ email: 'a@example.com', active: true, health: 'ok', windows: windows(13, 88), subscriptionType: 'max' });
    // The vault mirrors the live credential, so a sign-in over it loses nothing.
    expect(tokenIn(world.vault.location(snap.accounts[0].id))).toBe('tok-A-1');
    expect(snap.lastSwitch).toBeNull();
  });

  it('adopts a sign-in made outside the pool and keeps the account it replaced', async () => {
    writeCredential(world.live, 'tok-A-1');
    await pool.start();
    const a = accountIdFor('A');

    writeCredential(world.live, 'tok-D-1'); // `claude auth login` in a terminal, as someone else
    await pool.tick();

    expect(liveEmail()).toBe('d@example.com');
    expect(tokenIn(world.vault.location(a))).toBe('tok-A-1');
    expect(pool.snapshot().lastSwitch).toMatchObject({ fromAccountId: a, reason: 'sign_in' });
  });

  it('follows a token refresh without treating it as a new account', async () => {
    writeCredential(world.live, 'tok-A-1');
    await pool.start();
    writeCredential(world.live, 'tok-A-2'); // the CLI renewed it
    await pool.tick();
    const snap = pool.snapshot();
    expect(snap.accounts).toHaveLength(1);
    expect(snap.lastSwitch).toBeNull();
    expect(tokenIn(world.vault.location(snap.accounts[0].id))).toBe('tok-A-2');
  });
});

describe('ClaudeAccountPool — adding accounts', () => {
  beforeEach(async () => {
    writeCredential(world.live, 'tok-A-1');
    await pool.start();
  });

  it('signs another account in to its own config dir without touching the live one', async () => {
    const b = await addAccount('B');
    const snap = pool.snapshot();
    expect(snap.accounts.map((x) => [x.email, x.active])).toEqual([['a@example.com', true], ['b@example.com', false]]);
    expect(tokenIn(world.vault.location(b))).toBe('tok-B-login');
    expect(tokenIn(world.live)).toBe('tok-A-1');
    // The login ran in a staging dir under the vault, now gone.
    expect(world.logins[0].location.configDir.startsWith(world.vault.root)).toBe(true);
    expect(fs.readdirSync(world.vault.root).filter((e) => e.startsWith('.staging-'))).toEqual([]);
  });

  it('signing in to an account the pool has replaces its credential instead of duplicating it', async () => {
    const b = await addAccount('B');
    fs.rmSync(path.join(world.vault.location(b).configDir, '.credentials.json'));
    expect(pool.snapshot().accounts.find((x) => x.id === b)!.health).toBe('signed_out');

    const again = await addAccount('B');
    expect(again).toBe(b);
    expect(pool.snapshot().accounts).toHaveLength(2);
    expect(tokenIn(world.vault.location(b))).toBe('tok-B-login');
  });

  it('a fresh sign-in to the live account becomes the live credential', async () => {
    await addAccount('A');
    expect(tokenIn(world.live)).toBe('tok-A-login');
    expect(pool.snapshot().accounts).toHaveLength(1);
  });
});

describe('ClaudeAccountPool — switching', () => {
  beforeEach(async () => {
    writeCredential(world.live, 'tok-A-1');
    fs.writeFileSync(world.live.globalConfigPath, JSON.stringify({ numStartups: 5, oauthAccount: { accountUuid: 'acc-A', organizationUuid: 'org-A', emailAddress: 'a@example.com', fromCli: 'A' } }));
    world.settings.autoSwitch = false;
    await pool.start();
  });

  it('moves the live slot, keeping the outgoing account whole in the vault', async () => {
    const a = accountIdFor('A');
    const b = await addAccount('B');
    await pool.activate(b);

    expect(tokenIn(world.live)).toBe('tok-B-login');
    expect(tokenIn(world.vault.location(a))).toBe('tok-A-1');
    // The CLI's own account record follows; the rest of its config is untouched.
    const config = JSON.parse(fs.readFileSync(world.live.globalConfigPath, 'utf8'));
    expect(config.numStartups).toBe(5);
    expect(config.oauthAccount).toMatchObject({ accountUuid: 'acc-B', organizationUuid: 'org-B', fromCli: true });
    // …and the outgoing account keeps its full record for the way back.
    expect(readOauthAccount(world.vault.location(a))).toMatchObject({ accountUuid: 'acc-A', fromCli: 'A' });
    expect(pool.snapshot().lastSwitch).toMatchObject({ fromAccountId: a, toAccountId: b, reason: 'manual', trigger: null });
    expect(liveEmail()).toBe('b@example.com');

    // A further round sees its own write, not an outside sign-in.
    await pool.tick();
    expect(pool.snapshot().lastSwitch?.reason).toBe('manual');

    await pool.activate(a);
    expect(tokenIn(world.live)).toBe('tok-A-1');
    expect(JSON.parse(fs.readFileSync(world.live.globalConfigPath, 'utf8')).oauthAccount).toMatchObject({ accountUuid: 'acc-A', fromCli: 'A' });
  });

  it('waits for a CLI that is renewing the live token, then switches', async () => {
    const b = await addAccount('B');
    const lock = path.join(world.live.configDir, '.oauth_refresh.lock');
    fs.mkdirSync(lock);
    const switching = pool.activate(b);
    await new Promise((r) => setTimeout(r, 120));
    expect(tokenIn(world.live)).toBe('tok-A-1');
    fs.rmdirSync(lock);
    await switching;
    expect(tokenIn(world.live)).toBe('tok-B-login');
  });

  it('refuses an account that is not signed in', async () => {
    const b = await addAccount('B');
    fs.rmSync(path.join(world.vault.location(b).configDir, '.credentials.json'));
    await expect(pool.activate(b)).rejects.toMatchObject({ status: 409 });
    expect(tokenIn(world.live)).toBe('tok-A-1');
  });

  it('will not replace an Anthropic Console sign-in', async () => {
    const b = await addAccount('B');
    fs.rmSync(path.join(world.live.configDir, '.credentials.json'));
    world.liveLoggedInWithoutPlan = true;
    await pool.tick();
    expect(pool.snapshot().liveUnmanaged).toBe('console');
    await expect(pool.activate(b)).rejects.toBeInstanceOf(ClaudeAccountPoolError);
    expect(tokenIn(world.live)).toBeNull();
  });

  it('a workspace with no sign-in starts on the first account added', async () => {
    fs.rmSync(path.join(world.live.configDir, '.credentials.json'));
    await pool.tick();
    expect(pool.snapshot().liveUnmanaged).toBe('none');
    await addAccount('B');
    expect(tokenIn(world.live)).toBe('tok-B-login');
    expect(liveEmail()).toBe('b@example.com');
  });
});

describe('ClaudeAccountPool — switching by itself', () => {
  beforeEach(async () => {
    writeCredential(world.live, 'tok-A-1');
    world.usage = { A: windows(20, 40), B: windows(10, 70), C: windows(30, 20) };
    world.settings.autoSwitch = false;
    await pool.start();
    await addAccount('B');
    await addAccount('C');
    world.settings.autoSwitch = true;
  });

  it('moves to the account with the most headroom when the live one reaches the threshold', async () => {
    world.usage.A = windows(20, 99);
    world.clock.t += 61_000; // the live account is due again
    world.usageCalls = [];
    await pool.tick();

    expect(liveEmail()).toBe('c@example.com'); // peak 30 beats B's 70
    expect(pool.snapshot().lastSwitch).toMatchObject({ reason: 'auto', trigger: { label: 'Weekly', percent: 99 } });
    // The idle accounts were measured again before choosing.
    expect(world.usageCalls.slice(0, 3).map(who)).toEqual(['A', 'B', 'C']);
  });

  it('stays put, and says so once, when no account has headroom', async () => {
    world.usage = { A: windows(100, 50), B: windows(99, 10), C: windows(10, 99.5) };
    world.clock.t += 61_000;
    await pool.tick();
    world.clock.t += 61_000;
    await pool.tick();
    expect(liveEmail()).toBe('a@example.com');
    expect(world.logs.filter((l) => l.includes('no other account has headroom'))).toHaveLength(1);
  });

  it('does nothing when auto-switch is off', async () => {
    world.settings.autoSwitch = false;
    world.usage.A = windows(100, 100);
    world.clock.t += 61_000;
    await pool.tick();
    expect(liveEmail()).toBe('a@example.com');
  });

  it('honours a lower threshold', async () => {
    pool.updateSettings({ thresholdPercent: 60 });
    world.usage.A = windows(65, 10);
    world.clock.t += 61_000;
    await pool.tick();
    expect(liveEmail()).toBe('c@example.com');
  });

  it('moves off a live sign-in Anthropic refuses', async () => {
    world.refusedTokens.add('tok-A-1');
    world.clock.t += 61_000;
    await pool.tick();
    expect(liveEmail()).toBe('c@example.com');
    expect(pool.snapshot().lastSwitch?.trigger).toEqual({ label: 'Sign-in refused', percent: null });
  });
});

/** What the CLI leaves when Anthropic rejects a refresh token (invalid_grant): the sign-in, blanked (verified on 2.1.308). */
function markDead(location: ClaudeConfigLocation): void {
  const file = path.join(location.configDir, '.credentials.json');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { claudeAiOauth: Record<string, unknown> };
  parsed.claudeAiOauth = { ...parsed.claudeAiOauth, accessToken: '', refreshToken: '', expiresAt: 0 };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(parsed));
  fs.renameSync(`${file}.tmp`, file);
}

describe('ClaudeAccountPool — a live sign-in that died', () => {
  beforeEach(async () => {
    writeCredential(world.live, 'tok-A-1');
    fs.writeFileSync(world.live.globalConfigPath, JSON.stringify({ oauthAccount: { accountUuid: 'acc-A', organizationUuid: 'org-A', emailAddress: 'a@example.com' } }));
    world.usage = { A: windows(20, 40), B: windows(10, 70), C: windows(30, 20) };
    world.settings.autoSwitch = false;
    await pool.start();
    await addAccount('B');
    await addAccount('C');
    world.settings.autoSwitch = true;
  });

  it('moves to another account when the CLI blanks the live sign-in Anthropic rejected', async () => {
    const switched: unknown[][] = [];
    pool.on('switched', (...args: unknown[]) => switched.push(args));
    markDead(world.live);
    await pool.tick();

    // Said as an automatic switch: the turns refused for the sign-in go out again on it.
    expect(switched).toEqual([[accountIdFor('C'), 'auto']]);
    expect(liveEmail()).toBe('c@example.com');
    expect(tokenIn(world.live)).toBe('tok-C-login');
    expect(pool.snapshot().lastSwitch).toMatchObject({ fromAccountId: accountIdFor('A'), reason: 'auto', trigger: { label: 'Sign-in refused', percent: null } });
    // The dead account says so; its vault copy is kept (a copy renewed apart
    // from the live slot may still work — its next renewal there tells).
    expect(pool.snapshot().accounts.find((x) => x.email === 'a@example.com')).toMatchObject({ active: false, health: 'needs_sign_in' });
    expect(tokenIn(world.vault.location(accountIdFor('A')))).toBe('tok-A-1');
  });

  it('with auto-switch off, keeps the account live and says it needs a sign-in', async () => {
    world.settings.autoSwitch = false;
    markDead(world.live);
    await pool.tick();

    expect(pool.snapshot().accounts.find((x) => x.active)).toMatchObject({ email: 'a@example.com', health: 'needs_sign_in' });
    expect(pool.snapshot().liveUnmanaged).toBeNull();
  });

  it('signed in to again over the live slot, the account works again — and is not switched off', async () => {
    world.settings.autoSwitch = false;
    markDead(world.live);
    await pool.tick();
    world.settings.autoSwitch = true;
    writeCredential(world.live, 'tok-A-2');
    await pool.tick();

    expect(pool.snapshot().accounts.find((x) => x.active)).toMatchObject({ email: 'a@example.com', health: 'ok' });
    expect(pool.snapshot().lastSwitch).toBeNull();
  });

  it('a restarted pool knows whose dead sign-in the live slot holds, and moves off it', async () => {
    pool.stop();
    markDead(world.live);
    pool = makePool();
    await pool.start();

    expect(liveEmail()).toBe('c@example.com');
    expect(pool.snapshot().lastSwitch).toMatchObject({ fromAccountId: accountIdFor('A'), reason: 'auto' });
  });

  it('a coder refused for its sign-in has the pool look again at once', async () => {
    // Anthropic refuses the live token while the file still looks whole (no CLI blanked it).
    world.refusedTokens.add('tok-A-1');
    await pool.noteLiveSignInRefused();
    expect(liveEmail()).toBe('c@example.com');
  });
});

describe('ClaudeAccountPool — the live account before it is identified', () => {
  it('never renews the vault copy of the live sign-in, and moves off a live sign-in Anthropic refuses', async () => {
    writeCredential(world.live, 'tok-A-1');
    world.usage = { A: windows(20, 40), B: windows(10, 70) };
    await pool.start();
    await addAccount('B');
    pool.stop();

    // The workspace slept past the live token's expiry; at boot the CLI cannot
    // renew it in time and Anthropic refuses the expired token.
    world.clock.t += 9 * HOUR;
    writeCredential(world.vault.location(accountIdFor('B')), 'tok-B-2');
    world.refusedTokens.add('tok-A-1');
    const aDir = world.vault.location(accountIdFor('A')).configDir;
    world.statusCalls = [];
    pool = makePool();
    await pool.start();

    // Renewing A's vault copy would rotate the refresh token the live slot
    // still holds — and the next renewal there is refused for good.
    expect(world.statusCalls).not.toContain(aDir);
    expect(liveEmail()).toBe('b@example.com');
    expect(pool.snapshot().lastSwitch).toMatchObject({ fromAccountId: accountIdFor('A'), reason: 'auto', trigger: { label: 'Sign-in refused' } });
  });
});

describe('ClaudeAccountPool — a coder refused for a limit', () => {
  beforeEach(async () => {
    writeCredential(world.live, 'tok-A-1');
    // The usage figures lag: A reads 80% while its coder was just refused.
    world.usage = { A: windows(80, 40), B: windows(10, 70), C: windows(30, 20) };
    world.settings.autoSwitch = false;
    await pool.start();
    await addAccount('B');
    await addAccount('C');
    world.settings.autoSwitch = true;
  });
  const refusedSession = { rateLimitType: 'five_hour', label: 'Session', resetsAt: '2026-10-24T09:50:00.000Z' };

  it('switches at once on the coder\'s word, whatever the figures say', async () => {
    await pool.noteLiveRefused(refusedSession);
    expect(liveEmail()).toBe('c@example.com');
    expect(pool.snapshot().lastSwitch?.trigger).toEqual({ label: 'Session limit reached', percent: null });
  });

  it('says the new live account has room — so held turns go out', async () => {
    const headroom: string[] = [];
    pool.on('headroom', (id: string) => headroom.push(id));
    await pool.noteLiveRefused(refusedSession);
    expect(headroom).toEqual([accountIdFor('C')]);
  });

  it('never moves back to an account still refused, until its limit resets', async () => {
    const a = accountIdFor('A');
    await pool.noteLiveRefused(refusedSession); // A refused → C
    await pool.activate(accountIdFor('B'));
    world.usage.B = windows(99, 99);
    world.clock.t += 61_000;
    await pool.tick(); // B at its limit: C has headroom, A (80%) is still refused
    expect(liveEmail()).toBe('c@example.com');
    world.usage.C = windows(99, 99);
    world.clock.t += 61_000;
    await pool.tick(); // nothing has room — A is still refused till 09:50
    expect(liveEmail()).toBe('c@example.com');
    world.clock.t = Date.parse('2026-10-24T09:51:00Z');
    await pool.tick(); // A's session limit reset
    expect(pool.snapshot().accounts.find((x) => x.active)!.id).toBe(a);
  });

  it('with nowhere to go, waits — and says so the moment the limit resets', async () => {
    world.usage = { A: windows(80, 40), B: windows(99, 10), C: windows(10, 100) };
    const headroom: string[] = [];
    pool.on('headroom', (id: string) => headroom.push(id));
    await pool.noteLiveRefused(refusedSession);
    expect(liveEmail()).toBe('a@example.com');
    world.clock.t += 61_000;
    await pool.tick();
    expect(headroom).toEqual([]); // still refused till 09:50, whatever 80% says
    world.clock.t = Date.parse('2026-10-24T09:51:00Z');
    world.usage.A = windows(0, 40);
    await pool.tick();
    expect(headroom).toEqual([accountIdFor('A')]);
  });

  // Regression: every account at its limit, the live one's
  // coders reporting (so its endpoint is read only every few minutes) — the
  // card said "resets now" at 10:00 and the held turn went out at 10:00:55.
  it('reads the live account again the moment its limit resets, not at its next scheduled reading', async () => {
    world.usage = { A: windows(99, 40), B: windows(99, 10), C: windows(10, 100) };
    pool.noteLiveUsage(windows(99, 40)); // A's coders report: its endpoint is the fallback now
    const headroom: string[] = [];
    pool.on('headroom', (id: string) => headroom.push(id));
    await pool.noteLiveRefused({ rateLimitType: 'five_hour', label: 'Session', resetsAt: '2026-10-24T08:03:00.000Z' });
    expect(liveEmail()).toBe('a@example.com');
    world.clock.t = Date.parse('2026-10-24T08:03:01Z'); // one tick past the reset
    world.usage.A = windows(0, 40);
    await pool.tick();
    expect(headroom).toEqual([accountIdFor('A')]);
  });

  it('does not let a throttled read\'s backoff run past the reset', async () => {
    world.usage = { A: windows(99, 40), B: windows(99, 10), C: windows(10, 100) };
    world.throttled.add('A');
    const headroom: string[] = [];
    pool.on('headroom', (id: string) => headroom.push(id));
    await pool.noteLiveRefused({ rateLimitType: 'five_hour', label: 'Session', resetsAt: '2026-10-24T08:00:30.000Z' });
    world.clock.t = Date.parse('2026-10-24T08:00:31Z'); // before the 60s backoff is up
    world.throttled.delete('A');
    world.usage.A = windows(0, 40);
    await pool.tick();
    expect(headroom).toEqual([accountIdFor('A')]);
  });

  it('reads it again when the window at the threshold resets, even with no refusal to go by', async () => {
    const atLimit = (resetsAt: string): ClaudeUsageWindow[] => [
      { kind: 'session', label: 'Session', percent: 99, resetsAt },
      { kind: 'weekly', label: 'Weekly', percent: 40, resetsAt: '2026-10-28T23:00:00Z' },
    ];
    world.usage = { A: atLimit('2026-10-24T08:02:00Z'), B: windows(99, 10), C: windows(10, 100) };
    pool.noteLiveUsage(atLimit('2026-10-24T08:02:00Z'));
    const headroom: string[] = [];
    pool.on('headroom', (id: string) => headroom.push(id));
    world.clock.t = Date.parse('2026-10-24T08:02:01Z');
    world.usage.A = windows(0, 40);
    await pool.tick();
    expect(headroom).toEqual([accountIdFor('A')]);
  });
});

describe('ClaudeAccountPool — the live account\'s usage from its own coders', () => {
  // As seen on the dev box: 14 Claude processes on the live account, and its
  // usage endpoint answered nothing but 429 while the idle account read fine.
  beforeEach(async () => {
    writeCredential(world.live, 'tok-A-1');
    world.throttled.add('A');
    world.usage = { B: windows(10, 30) };
    world.settings.autoSwitch = false;
    await pool.start();
    await addAccount('B');
  });
  const reported = (session: number, weekly: number) => [
    { kind: 'session' as const, label: 'Session', percent: session, resetsAt: '2026-10-24T13:00:00.000Z' },
    { kind: 'weekly' as const, label: 'Weekly', percent: weekly, resetsAt: '2026-10-28T23:00:00.000Z' },
  ];
  const live = () => pool.snapshot().accounts.find((x) => x.active)!;

  it('says the endpoint is throttled instead of "measuring" forever', () => {
    expect(live().windows).toEqual([]);
    expect(live().healthDetail).toBe('Anthropic is limiting usage reads for this account. Its usage shows with the next Claude reply.');
  });

  it('shows what the coders report, at once', () => {
    pool.noteLiveUsage(reported(3, 98));
    expect(live()).toMatchObject({ health: 'ok', healthDetail: null, windows: reported(3, 98) });
  });

  it('keeps the endpoint\'s other windows beside the report', async () => {
    world.throttled.delete('A');
    world.usage.A = [...windows(1, 1), { kind: 'weekly_scoped', label: 'Weekly · Fable', percent: 4, resetsAt: null }];
    world.clock.t += 16 * 60_000;
    await pool.tick();
    pool.noteLiveUsage(reported(3, 98));
    expect(live().windows.map((w) => [w.label, w.percent])).toEqual([['Session', 3], ['Weekly', 98], ['Weekly · Fable', 4]]);
  });

  it('reads the endpoint for the live account only every few minutes while coders report', async () => {
    pool.noteLiveUsage(reported(3, 50));
    world.usageCalls = [];
    world.clock.t += 61_000;
    await pool.tick();
    expect(world.usageCalls.filter((t) => who(t) === 'A')).toEqual([]);
  });

  it('switches on a report that reaches the threshold', async () => {
    world.settings.autoSwitch = true;
    pool.noteLiveUsage(reported(3, 99));
    await until(() => liveEmail() === 'b@example.com');
    expect(pool.snapshot().lastSwitch?.trigger).toEqual({ label: 'Weekly', percent: 99 });
  });

  it('ignores a report that may still describe the account just switched away from', async () => {
    await pool.activate(accountIdFor('B'));
    const before = live().windows;
    pool.noteLiveUsage(reported(90, 90)); // a request A started before the switch
    expect(live().windows).toEqual(before);
    world.clock.t += 16_000;
    pool.noteLiveUsage(reported(12, 31));
    expect(live().windows).toEqual(reported(12, 31));
  });
});

describe('ClaudeAccountPool — idle accounts', () => {
  beforeEach(async () => {
    writeCredential(world.live, 'tok-A-1');
    world.settings.autoSwitch = false;
    await pool.start();
  });

  it('has the CLI renew an idle account’s token in that account’s own dir, never touching the live one', async () => {
    const b = await addAccount('B');
    const bDir = world.vault.location(b);
    writeCredential(bDir, 'tok-B-old', world.clock.t + 60_000); // about to expire
    world.onStatus = (location) => {
      if (location.configDir === bDir.configDir) writeCredential(location, 'tok-B-renewed');
    };
    world.statusCalls = [];
    world.usageCalls = [];
    world.clock.t += 5 * 60_000 + 1;
    await pool.tick();

    expect(world.statusCalls).toEqual([bDir.configDir]);
    expect(world.usageCalls).toContain('tok-B-renewed');
    expect(world.usageCalls).not.toContain('tok-B-old');
    expect(tokenIn(world.live)).toBe('tok-A-1');
  });

  it('marks an idle account Anthropic refuses as needing a sign-in', async () => {
    const b = await addAccount('B');
    world.refusedTokens.add('tok-B-login');
    world.clock.t += 5 * 60_000 + 1;
    await pool.tick();
    expect(pool.snapshot().accounts.find((x) => x.id === b)).toMatchObject({ health: 'needs_sign_in' });
  });
});

describe('ClaudeAccountPool — removing accounts', () => {
  beforeEach(async () => {
    writeCredential(world.live, 'tok-A-1');
    world.settings.autoSwitch = false;
    await pool.start();
  });

  it('revokes an idle account’s sign-in and forgets it', async () => {
    const b = await addAccount('B');
    const bDir = world.vault.location(b).configDir;
    await pool.remove(b);
    expect(world.signOuts).toEqual([bDir]);
    expect(fs.existsSync(path.dirname(bDir))).toBe(false);
    expect(pool.snapshot().accounts.map((x) => x.email)).toEqual(['a@example.com']);
  });

  it('switches away from the live account before removing it', async () => {
    const a = accountIdFor('A');
    await addAccount('B');
    await pool.tick(); // measure B
    await pool.remove(a);
    expect(tokenIn(world.live)).toBe('tok-B-login');
    expect(world.signOuts).toEqual([world.vault.location(a).configDir]);
    expect(pool.snapshot().accounts.map((x) => x.email)).toEqual(['b@example.com']);
  });

  it('on the RunHQ pool, removes the account still holding the live slot: no coder runs on it', async () => {
    world.gatewayLive = true;
    const a = accountIdFor('A');
    await pool.remove(a);
    expect(world.signOuts).toEqual([world.vault.location(a).configDir]);
    expect(tokenIn(world.live)).toBeNull();
    const snap = pool.snapshot();
    expect(snap.accounts).toEqual([]);
    expect(snap.liveUnmanaged).toBe('none');
    // Removing does not switch anyone off the pool.
    expect(world.gatewayLive).toBe(true);
  });

  it('on the RunHQ pool, removes the slot holder without moving another account into the slot', async () => {
    world.gatewayLive = true;
    const a = accountIdFor('A');
    await addAccount('B');
    await pool.tick();
    await pool.remove(a);
    expect(tokenIn(world.live)).toBeNull();
    expect(pool.snapshot().accounts.map((x) => [x.email, x.active])).toEqual([['b@example.com', false]]);
  });

  it('with the RunHQ pool added but not in use and no other account, moves coders onto the pool and removes the live account', async () => {
    const a = accountIdFor('A');
    await pool.remove(a);
    expect(world.gatewayLive).toBe(true);
    expect(tokenIn(world.live)).toBeNull();
    expect(world.signOuts).toEqual([world.vault.location(a).configDir]);
    const snap = pool.snapshot();
    expect(snap.accounts).toEqual([]);
    expect(snap.liveUnmanaged).toBe('none');
  });

  it('prefers another signed-in account over the RunHQ pool when one can take over', async () => {
    const a = accountIdFor('A');
    await addAccount('B');
    await pool.tick();
    await pool.remove(a);
    expect(world.gatewayLive).toBe(false);
    expect(tokenIn(world.live)).toBe('tok-B-login');
  });

  it('will not remove the live account when nothing can take over', async () => {
    world.gatewayAdded = false;
    await expect(pool.remove(accountIdFor('A'))).rejects.toMatchObject({ status: 409 });
    expect(tokenIn(world.live)).toBe('tok-A-1');
  });
});

describe('ClaudeAccountPool — the vault on disk', () => {
  it('keeps every account private to the workspace user', async () => {
    writeCredential(world.live, 'tok-A-1');
    await pool.start();
    const a = accountIdFor('A');
    const mode = (p: string) => fs.statSync(p).mode & 0o777;
    expect(mode(world.vault.root)).toBe(0o700);
    expect(mode(path.join(world.vault.root, a))).toBe(0o700);
    expect(mode(path.join(world.vault.root, a, 'account.json'))).toBe(0o600);
    expect(mode(path.join(world.vault.location(a).configDir, '.credentials.json'))).toBe(0o600);
  });

  it('never puts a token in the snapshot', async () => {
    writeCredential(world.live, 'tok-A-1');
    await pool.start();
    await addAccount('B');
    const wire = JSON.stringify(pool.snapshot());
    expect(wire).not.toContain('tok-');
    expect(wire).not.toContain('r-tok');
  });

  it('a restarted pool reads the same accounts back', async () => {
    writeCredential(world.live, 'tok-A-1');
    await pool.start();
    await addAccount('B');
    pool.stop();
    pool = makePool();
    await pool.start();
    expect(pool.snapshot().accounts.map((x) => [x.email, x.active])).toEqual([['a@example.com', true], ['b@example.com', false]]);
    expect(configDirLocation(world.vault.location(accountIdFor('B')).configDir).configDir.startsWith(world.vault.root)).toBe(true);
  });
});
