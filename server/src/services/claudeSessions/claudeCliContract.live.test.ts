/**
 * The chat surface's assumptions about the `claude` CLI, checked against the
 * INSTALLED binary — every item in `CLAUDE_CLI_ASSUMPTIONS`, one by one.
 *
 * This is the test that turns a CLI upgrade into a red build instead of a
 * wrong chat. It costs a few real turns (a minute or so) and needs a logged-in
 * `claude`; it skips itself when there is none. When it passes on a new
 * version, add that version to VALIDATED_CLAUDE_VERSIONS.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CLAUDE_CLI_ASSUMPTIONS, compareVersions, latestValidatedVersion, parseClaudeVersion } from './claudeCliContract.js';
import { readClaudeProcessRecord } from './claudeProcessRegistry.js';
import { parseTranscriptLines, refusedForSignIn, transcriptSettings } from './transcriptRecords.js';
import { transcriptPath } from './transcriptPaths.js';
import { openBackgroundAgents } from './transcriptBackgroundAgents.js';
import { parseProcStat } from '../procTree.js';
import { createRequire } from 'node:module';

/** A syntactically valid but never-issued Claude OAuth token of the given kind (`oat` access, `ort` refresh), made per run. */
const fakeClaudeOauthToken = (kind: 'oat' | 'ort'): string => `sk-ant-${kind}01-${randomUUID()}`;

// The interactive TUI is the only writer of `permission-mode` records, so
// that assumption is exercised through a real pty, the way a job's coder runs.
const require = createRequire(import.meta.url);
const pty = require('node-pty') as typeof import('node-pty');

const CLAUDE = process.env.RUNHQ_CLAUDE_BIN || 'claude';
const HOME = process.env.HOME || os.homedir();

/**
 * The environment a spawned `claude` gets. When this test itself runs inside
 * a Claude Code session, the child inherits a CLAUDE_CODE_CHILD_SESSION-style
 * marker that switches transcript persistence OFF ("Transcript saving is off
 * — inherited CLAUDE_CODE_CHILD_SESSION marker"); the server never carries
 * it, so the contract is checked without it.
 */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^CLAUDE_?CODE/i.test(key) && !/^CLAUDE_CODE_(FORCE|USE|DISABLE)/.test(key)) continue;
    if (key === 'ANTHROPIC_API_KEY') continue;
    env[key] = value;
  }
  return env;
}

function cliAvailable(): { version: string } | null {
  try {
    const version = parseClaudeVersion(execFileSync(CLAUDE, ['--version'], { encoding: 'utf8', timeout: 15_000 }));
    if (!version) return null;
    if (!fs.existsSync(path.join(HOME, '.claude', '.credentials.json'))) return null;
    return { version };
  } catch {
    return null;
  }
}

const cli = cliAvailable();
const describeLive = cli ? describe : describe.skip;

/** A stream-json session driven by hand, the way ClaudeCodeSessionManager drives it. */
class Session {
  child: ChildProcess;
  events: Array<Record<string, unknown>> = [];
  private buffer = '';
  private waiters: Array<{ test: (e: Record<string, unknown>) => boolean; resolve: (e: Record<string, unknown>) => void }> = [];
  constructor(args: string[], cwd: string) {
    this.child = spawn(CLAUDE, ['--print', '--verbose', '--output-format', 'stream-json', '--input-format', 'stream-json', '--include-partial-messages', '--replay-user-messages', ...args], {
      cwd,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout!.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      let i: number;
      while ((i = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line) as Record<string, unknown>;
          this.events.push(event);
          this.waiters = this.waiters.filter((w) => (w.test(event) ? (w.resolve(event), false) : true));
        } catch {
          /* partial */
        }
      }
    });
  }
  send(obj: unknown): void {
    this.child.stdin!.write(JSON.stringify(obj) + '\n');
  }
  wait(test: (e: Record<string, unknown>) => boolean, ms = 60_000): Promise<Record<string, unknown>> {
    const found = this.events.find(test);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for event')), ms);
      this.waiters.push({ test, resolve: (e) => { clearTimeout(timer); resolve(e); } });
    });
  }
  control(subtype: string, extra: Record<string, unknown> = {}): Promise<{ subtype: string; error?: string; response?: Record<string, unknown> }> {
    const id = `c-${randomUUID()}`;
    this.send({ type: 'control_request', request_id: id, request: { subtype, ...extra } });
    return this.wait((e) => e.type === 'control_response' && (e.response as { request_id?: string })?.request_id === id).then(
      (e) => e.response as { subtype: string; error?: string; response?: Record<string, unknown> },
    );
  }
  say(text: string): Promise<Record<string, unknown>> {
    this.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
    const before = this.events.length;
    return this.wait((e) => e.type === 'result' && this.events.indexOf(e) >= before, 90_000);
  }
  kill(): void {
    this.child.kill('SIGTERM');
  }
}

describeLive('claude CLI contract (installed binary)', () => {
  let cwd: string;
  let help: string;
  beforeAll(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-contract-'));
    cwd = fs.realpathSync(cwd);
    help = execFileSync(CLAUDE, ['--help'], { encoding: 'utf8', timeout: 15_000 });
    console.log(`[contract] claude ${cli!.version}; last validated ${latestValidatedVersion()}`);
  });
  afterAll(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('is a version the assumptions were verified against — or newer, in which case this file is the verification', () => {
    expect(compareVersions(cli!.version, latestValidatedVersion())).toBeGreaterThanOrEqual(0);
    expect(CLAUDE_CLI_ASSUMPTIONS.length).toBeGreaterThan(0);
  });

  it('accepts every flag the chat passes, and the permission modes it offers', () => {
    for (const flag of ['--print', '--verbose', '--output-format', '--input-format', '--include-partial-messages', '--replay-user-messages', '--session-id', '--resume', '--permission-mode', '--model', '--effort', '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--name']) {
      expect(help, flag).toContain(flag);
    }
    const choices = help.match(/--permission-mode <mode>[\s\S]*?\(choices:([\s\S]*?)\)/)?.[1] ?? '';
    for (const mode of ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan']) expect(choices, mode).toContain(`"${mode}"`);
  });

  it('switches to bypassPermissions live only when the launch allowed it (--allow-dangerously-skip-permissions)', async () => {
    const bare = new Session(['--session-id', randomUUID(), '--permission-mode', 'default'], cwd);
    const allowed = new Session(['--session-id', randomUUID(), '--permission-mode', 'default', '--allow-dangerously-skip-permissions'], cwd);
    try {
      expect((await bare.control('initialize')).subtype).toBe('success');
      const refused = await bare.control('set_permission_mode', { mode: 'bypassPermissions' });
      expect(refused.subtype).toBe('error');
      expect(refused.error).toMatch(/--dangerously-skip-permissions/);

      // The allowance alone does not bypass: the session still starts in the mode it was given.
      const init = await allowed.control('initialize');
      expect(init.response?.current_permission_mode).toBe('default');
      expect((await allowed.control('set_permission_mode', { mode: 'bypassPermissions' })).subtype).toBe('success');
      expect((await allowed.control('set_permission_mode', { mode: 'default' })).subtype).toBe('success');
    } finally {
      bare.kill();
      allowed.kill();
    }
  });

  it('speaks the control protocol the chat relies on, and writes the registry and transcript records it reads', async () => {
    const sessionId = randomUUID();
    const s = new Session(['--session-id', sessionId, '--name', 'contract-probe', '--permission-mode', 'default', '--effort', 'low'], cwd);
    try {
      // initialize → model list + current mode
      const init = await s.control('initialize');
      expect(init.subtype).toBe('success');
      expect(Array.isArray(init.response?.models)).toBe(true);
      expect((init.response?.models as unknown[]).length).toBeGreaterThan(0);
      expect(init.response?.current_permission_mode).toBe('default');
      const first = (init.response?.models as Array<Record<string, unknown>>)[0];
      for (const key of ['value', 'resolvedModel', 'displayName', 'description']) expect(first, key).toHaveProperty(key);

      // The effort the session runs at is neither in `initialize` nor in
      // `system/init`; `get_settings` reports it — here the --effort flag.
      expect(init.response).not.toHaveProperty('effort');
      const applied = (r: Record<string, unknown> | undefined) => (r?.applied as { model?: unknown; effort?: unknown } | undefined);
      const spawned = await s.control('get_settings');
      expect(spawned.subtype).toBe('success');
      expect(applied(spawned.response)?.effort).toBe('low');
      expect(typeof applied(spawned.response)?.model).toBe('string');

      // live mode + model changes; effort is spawn-only
      expect((await s.control('set_permission_mode', { mode: 'acceptEdits' })).subtype).toBe('success');
      // Haiku 4.5 by id: the `haiku` alias is Haiku 5.5 since 2.1.3xx, which has
      // effort levels; 4.5 is the model on offer that still has none.
      expect((await s.control('set_model', { model: 'claude-haiku-4-5-20251001' })).subtype).toBe('success');
      const effort = await s.control('set_effort', { effort: 'high' });
      expect(effort.subtype).toBe('error');
      // A model without effort levels reports none — the read-back after a
      // model change is what keeps the announced effort truthful.
      const haikuEffort = await s.control('get_settings');
      expect(applied(haikuEffort.response)?.effort).toBeNull();
      expect(applied(haikuEffort.response)?.model).toMatch(/haiku/);

      // a turn: init event, echoed user turn, assistant with model + stop_reason, result
      const result = await s.say('Reply with exactly: CONTRACT');
      expect(result.subtype).toBe('success');
      const sysInit = s.events.find((e) => e.type === 'system' && e.subtype === 'init')!;
      expect(sysInit.session_id).toBe(sessionId);
      expect(sysInit.permissionMode).toBe('acceptEdits');
      expect(typeof sysInit.model).toBe('string');
      expect(sysInit).not.toHaveProperty('effort');
      expect(s.events.some((e) => e.type === 'user' && (e as { isReplay?: boolean }).isReplay === true)).toBe(true);
      const assistants = s.events.filter((e) => e.type === 'assistant').map((e) => e.message as { model: string; stop_reason: string | null });
      expect(assistants.some((m) => /haiku/.test(m.model))).toBe(true);
      // The live stream ends a turn with `result` (its stop_reason is the
      // turn's); the transcript's assistant record carries stop_reason too,
      // which is what a read-only mirror keys on — asserted below on disk.
      expect(result.stop_reason).toBe('end_turn');

      // interrupt is answered
      expect((await s.control('interrupt')).subtype).toBe('success');

      // registry: pid + sessionId + procStart matching /proc
      const record = readClaudeProcessRecord(s.child.pid!, HOME);
      expect(record?.sessionId).toBe(sessionId);
      expect(record?.cwd).toBe(cwd);
      const stat = parseProcStat(s.child.pid!, fs.readFileSync(`/proc/${s.child.pid}/stat`, 'utf8'));
      expect(record?.procStart).toBe(stat?.starttime);

      // transcript: filed under the slug, with the record shapes we parse.
      // Records are flushed lazily, so the file is read once the process has
      // exited — which is also when a coder's transcript is read in practice
      // (a mirror tails it and tolerates the lag).
      const file = transcriptPath(cwd, sessionId, HOME);
      s.kill();
      await new Promise<void>((resolve) => s.child.once('exit', () => resolve()));
      expect(fs.existsSync(file)).toBe(true);
      const records = parseTranscriptLines(fs.readFileSync(file, 'utf8'));
      const user = records.find((r) => r.type === 'user' && !r.isMeta)!;
      expect(user.cwd).toBe(cwd);
      expect((user.message as { role: string }).role).toBe('user');
      const assistantRecords = records.filter((r) => r.type === 'assistant').map((r) => r.message as { model?: string; stop_reason?: string | null });
      expect(assistantRecords.some((m) => typeof m.model === 'string')).toBe(true);
      expect(assistantRecords.at(-1)?.stop_reason).toBe('end_turn');
      // A stream-json session writes no permission-mode record (verified
      // 2.1.266); the TUI does — see the pty test below. The mode it ran
      // under is stamped on its user turns instead, which is what a
      // re-attach reads to resume in the same mode.
      expect(records.some((r) => r.type === 'permission-mode')).toBe(false);
      expect(typeof user.permissionMode).toBe('string');
      expect(transcriptSettings(records).permissionMode).toBe(user.permissionMode);
      expect(records.some((r) => r.type === 'custom-title' && r.customTitle === 'contract-probe')).toBe(true);
      // `<local-command-stdout>` wrappers appear when a slash command runs in
      // the TUI; a control-request set_model writes none on 2.1.266. The chat
      // renders them as status lines when present — tolerated, not required.
    } finally {
      s.kill();
    }
  }, 180_000);

  it('records a stream-json run\'s launch mode on each prompt, and a live change nowhere until the next one', async () => {
    // What a re-attach inherits (instances.ts, JobClaudeSessionService): a job
    // coder's launch mode is on file with its prompts. A mode picked live with
    // no prompt after it is NOT — which is why RunHQ keeps its own record of
    // it (conversationModes.ts) instead of trusting the transcript alone.
    const sessionId = randomUUID();
    const s = new Session(['--session-id', sessionId, '--name', 'contract-mode', '--permission-mode', 'acceptEdits'], cwd);
    const file = transcriptPath(cwd, sessionId, HOME);
    try {
      expect((await s.say('Reply with exactly: MODE')).subtype).toBe('success');
      expect((await s.control('set_permission_mode', { mode: 'plan' })).subtype).toBe('success');
      await new Promise((r) => setTimeout(r, 3000));
      s.kill();
      await new Promise<void>((resolve) => s.child.once('exit', () => resolve()));
      const records = parseTranscriptLines(fs.readFileSync(file, 'utf8'));
      const prompt = records.find((r) => r.type === 'user' && !r.isMeta)!;
      expect(prompt.permissionMode).toBe('acceptEdits');
      expect(records.some((r) => r.type === 'permission-mode')).toBe(false);
      const settings = transcriptSettings(records);
      expect(settings.permissionMode).toBe('acceptEdits');
      expect(settings.permissionModeAt).toBe(Date.parse(prompt.timestamp as string));
    } finally {
      s.kill();
    }
  }, 180_000);

  it('resumes by uuid: a flag-set model and the mode are NOT restored, a live-set model is', async () => {
    const sessionId = randomUUID();
    const first = new Session(['--session-id', sessionId, '--name', 'contract-resume', '--model', 'haiku', '--permission-mode', 'plan'], cwd);
    try {
      expect((await first.say('Reply with exactly: ONE')).subtype).toBe('success');
    } finally {
      first.kill();
    }
    await new Promise((r) => setTimeout(r, 1500));

    // Flagless resume: the session comes back, but neither the `--model` flag
    // nor the permission mode of the first run is remembered. This is why a
    // hand-off passes both explicitly.
    const resumed = new Session(['--resume', sessionId], cwd);
    try {
      // A live model change is what the CLI persists into the session.
      expect((await resumed.control('set_model', { model: 'haiku' })).subtype).toBe('success');
      expect((await resumed.say('Reply with exactly: TWO')).subtype).toBe('success');
      const init = resumed.events.find((e) => e.type === 'system' && e.subtype === 'init')!;
      expect(init.session_id).toBe(sessionId);
      // Not `plan`: the mode is per-invocation. What it falls back to is the
      // user's configured default (`default`, or `auto` on a host set up so).
      expect(init.permissionMode).not.toBe('plan');
    } finally {
      resumed.kill();
    }
    await new Promise((r) => setTimeout(r, 1500));

    const again = new Session(['--resume', sessionId], cwd);
    try {
      expect((await again.say('Reply with exactly: THREE')).subtype).toBe('success');
      const init = again.events.find((e) => e.type === 'system' && e.subtype === 'init')!;
      expect(String(init.model)).toMatch(/haiku/); // the live-set model came back
    } finally {
      again.kill();
    }

  }, 240_000);

  it('records a background agent\'s launch and its end in the transcript, where a terminal coder\'s guard reads them', async () => {
    const sessionId = randomUUID();
    const s = new Session(['--session-id', sessionId, '--model', 'haiku', '--permission-mode', 'bypassPermissions'], cwd);
    try {
      const startedAt = Date.now() - 1_000;
      const result = await s.say(
        'Use the Agent tool exactly once, with run_in_background set to true, subagent_type "general-purpose", '
        + 'description "contract probe", and the prompt "Reply with exactly: PROBED". Then reply with exactly: LAUNCHED',
      );
      expect(result.subtype).toBe('success');
      // The agent ends on its own and the CLI delivers its notification as a
      // turn of its own — written to the transcript, not echoed on the stream.
      const file = transcriptPath(cwd, sessionId, HOME);
      const delivered = () => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n')
        .some((l) => l.includes('<task-notification>') && (l.includes('"queue-operation"') || l.startsWith('{"parentUuid"') && l.includes('"type":"user"')));
      for (const deadline = Date.now() + 120_000; !delivered(); ) {
        if (Date.now() > deadline) throw new Error('no task-notification delivered within 120s');
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      const record = readClaudeProcessRecord(s.child.pid!, HOME);
      expect(typeof record?.startedAt).toBe('number');
      s.kill();
      await new Promise<void>((resolve) => s.child.once('exit', () => resolve()));

      const records = parseTranscriptLines(fs.readFileSync(file, 'utf8'));
      const launches = records.filter((r) => r.type === 'user' && (r.toolUseResult as { status?: unknown } | undefined)?.status === 'async_launched');
      expect(launches).toHaveLength(1);
      const agentId = (launches[0].toolUseResult as { agentId: string }).agentId;
      expect(agentId).toMatch(/^[a-z0-9]+$/);
      // Launched and finished: nothing left open — and the launch alone reads as open.
      expect(openBackgroundAgents(file, startedAt)).toEqual([]);
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      const launchLine = lines.findIndex((l) => l.includes('"async_launched"'));
      const cut = path.join(cwd, 'cut.jsonl');
      fs.writeFileSync(cut, lines.slice(0, launchLine + 1).join('\n') + '\n');
      expect(openBackgroundAgents(cut, startedAt)).toEqual([agentId]);
    } finally {
      s.kill();
    }
  }, 240_000);

  it('a conversation exists only once written: no turn → no transcript, and --resume at an unknown id exits 1', () => {
    // What the PTY relaunch path depends on (see claudeConversationStore.ts).
    // A session that ends before its first model turn leaves nothing resumable…
    const unused = randomUUID();
    expect(() => execFileSync(CLAUDE, ['--session-id', unused, '--name', 'contract-noturn'], {
      cwd, env: childEnv(), input: '', encoding: 'utf8', timeout: 60_000,
    })).toThrow();
    expect(fs.existsSync(transcriptPath(cwd, unused, HOME))).toBe(false);

    // …and resuming it is a hard failure, not a fresh start: the job's coder
    // never comes up, which is why the relaunch must ask before it resumes.
    let out = '';
    let failed = false;
    try {
      execFileSync(CLAUDE, ['--resume', unused, '-p', 'hi'], {
        cwd, env: childEnv(), input: '', encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      failed = true;
      const e = err as { stdout?: string; stderr?: string };
      out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    expect(failed).toBe(true);
    expect(out).toContain(`No conversation found with session ID: ${unused}`);
  }, 180_000);

  it('--session-id at a held id: refused from the conversation\'s own directory, a silent second conversation from another', async () => {
    // What the chat relaunch depends on (see JobClaudeSessionService.ts): once
    // the CLI holds a conversation, it must be RESUMED — `--session-id` is
    // never a way back into it.
    const sessionId = randomUUID();
    const first = new Session(['--session-id', sessionId, '--name', 'contract-held', '--model', 'haiku'], cwd);
    try {
      expect((await first.say('Remember the word: pelican. Reply with exactly: ok')).subtype).toBe('success');
    } finally {
      first.kill();
    }
    await new Promise((r) => setTimeout(r, 1500));
    expect(fs.existsSync(transcriptPath(cwd, sessionId, HOME))).toBe(true);

    // From the directory the transcript is filed under: exit 1, "already in use".
    let out = '';
    let failed = false;
    try {
      execFileSync(CLAUDE, ['--session-id', sessionId, '-p', 'hi', '--model', 'haiku'], {
        cwd, env: childEnv(), input: '', encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      failed = true;
      const e = err as { stdout?: string; stderr?: string };
      out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    expect(failed).toBe(true);
    expect(out).toContain(`Session ID ${sessionId} is already in use`);

    // From another directory: no refusal — a NEW conversation under the same
    // id, filed under that directory, with no memory of the first.
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-contract-elsewhere-')));
    try {
      const forked = new Session(['--session-id', sessionId, '--model', 'haiku'], elsewhere);
      try {
        const result = await forked.say('What word did I ask you to remember? Reply with just that word, or exactly NONE if I never did.');
        expect(result.subtype).toBe('success');
        expect(String(result.result)).not.toMatch(/pelican/i);
      } finally {
        forked.kill();
      }
      await new Promise((r) => setTimeout(r, 1500));
      expect(fs.existsSync(transcriptPath(elsewhere, sessionId, HOME))).toBe(true);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
      fs.rmSync(path.dirname(transcriptPath(elsewhere, sessionId, HOME)), { recursive: true, force: true });
    }
  }, 240_000);

  it('the interactive TUI records its permission mode in the transcript, and its process in the registry', async () => {
    const sessionId = randomUUID();
    const term = pty.spawn(CLAUDE, ['--session-id', sessionId, '--permission-mode', 'plan', '--name', 'contract-tui'], {
      name: 'xterm-256color', cols: 120, rows: 30, cwd, env: childEnv(),
    });
    let output = '';
    term.onData((d) => { output += d; });
    const file = transcriptPath(cwd, sessionId, HOME);
    const until = async (test: () => boolean, ms: number) => {
      const deadline = Date.now() + ms;
      while (!test() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
      return test();
    };
    try {
      // A fresh directory gets the folder-trust prompt first; then the prompt
      // box; then a turn, so the transcript exists.
      expect(await until(() => /trust this folder|\u001b\[\?2004h|›/i.test(output), 30_000)).toBe(true);
      if (/trust this folder/i.test(output)) {
        term.write('\r');
        await new Promise((r) => setTimeout(r, 3_000));
      }
      await new Promise((r) => setTimeout(r, 2_000));
      term.write('Reply with exactly: TUI\r');
      expect(await until(() => fs.existsSync(file) && /"type":"permission-mode"/.test(fs.readFileSync(file, 'utf8')), 90_000)).toBe(true);
      const records = parseTranscriptLines(fs.readFileSync(file, 'utf8'));
      expect(transcriptSettings(records).permissionMode).toBe('plan');
      // The registry names this process and its conversation.
      const record = readClaudeProcessRecord(term.pid, HOME);
      expect(record?.sessionId).toBe(sessionId);
    } finally {
      term.kill('SIGTERM');
    }
  }, 150_000);

  it('reports "never signed in" as the CLI\'s own text, and exposes sign-in through documented commands', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-nologin-'));
    try {
      const env = { ...childEnv(), HOME: home };
      // Logged out, the command prints its JSON and exits 1 — the exit code IS the answer.
      let statusOut = '';
      try {
        statusOut = execFileSync(CLAUDE, ['auth', 'status', '--json'], { encoding: 'utf8', env, timeout: 30_000 });
      } catch (err) {
        statusOut = String((err as { stdout?: string }).stdout ?? '');
      }
      const status = JSON.parse(statusOut) as { loggedIn: boolean };
      expect(status.loggedIn).toBe(false);
      const help = execFileSync(CLAUDE, ['auth', 'login', '--help'], { encoding: 'utf8', env, timeout: 30_000 });
      expect(help).toMatch(/Sign in/);
      // Both account types the chat's sign-in panel offers, by their documented flags.
      expect(help).toMatch(/--claudeai\s+Use Claude subscription/);
      expect(help).toMatch(/--console\s+Use Anthropic Console \(API usage billing\)/);
      // The status JSON carries the fields the panel names the account by.
      const statusFields = JSON.parse(statusOut) as Record<string, unknown>;
      expect(statusFields.authMethod).toBe('none');
      expect(typeof statusFields.apiProvider).toBe('string');
      // A turn with no login: a plain error whose wording the chat keys on.
      // The CLI exits non-zero on an error result; the JSON is still on stdout.
      let out = '';
      try {
        out = execFileSync(CLAUDE, ['--print', '--output-format', 'json', '-p', 'hi'], { encoding: 'utf8', env, cwd, timeout: 90_000 });
      } catch (err) {
        out = String((err as { stdout?: string }).stdout ?? '');
      }
      const result = JSON.parse(out) as { is_error?: boolean; result?: string; api_error_status?: number };
      expect(result.is_error).toBe(true);
      expect(result.result).toMatch(/not logged in/i);
      expect(result.result).toMatch(/\/login/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it('files every sign-in refusal in the transcript — the prompt, then a tagged failure — which is how a resume sends it again', async () => {
    // The live `result` (a 401, "Not logged in") is never on file, so the
    // transcript's own record of the refusal is the whole of what a process
    // resuming after a restart can go by (refusedForSignIn). A 401 comes with
    // the same tagged failure message as the rest; a CLI that stopped filing
    // it would leave a signed-in person's kickoff unsent.
    const cases: Array<{ label: string; env: Record<string, string>; status: number | null }> = [
      { label: 'never signed in', env: {}, status: null },
      // A token with no refresh path: the API's own 401, sent and refused.
      { label: 'a 401', env: { CLAUDE_CODE_OAUTH_TOKEN: fakeClaudeOauthToken('oat') }, status: 401 },
    ];
    for (const c of cases) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-refused-'));
      try {
        fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
        const sessionId = randomUUID();
        let out = '';
        try {
          out = execFileSync(CLAUDE, ['--print', '--output-format', 'json', '--session-id', sessionId, '-p', `refused prompt (${c.label})`], {
            encoding: 'utf8',
            env: { ...childEnv(), HOME: home, ...c.env },
            cwd,
            timeout: 90_000,
          });
        } catch (err) {
          out = String((err as { stdout?: string }).stdout ?? '');
        }
        const result = JSON.parse(out) as { is_error?: boolean; api_error_status?: number | null };
        expect(result.is_error, c.label).toBe(true);
        expect(result.api_error_status ?? null, c.label).toBe(c.status);
        const records = parseTranscriptLines(fs.readFileSync(transcriptPath(cwd, sessionId, home), 'utf8'));
        const failure = records.filter((r) => r.type === 'assistant').at(-1);
        expect(failure?.error, c.label).toBe('authentication_failed');
        expect(refusedForSignIn(records), c.label).toEqual([`refused prompt (${c.label})`]);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  }, 240_000);

  it('`auth login --console` is the same paste-a-code flow as the default, behind the Anthropic Console link', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-console-'));
    // The flow is driven in a pty exactly as ClaudeLoginService drives it; the
    // assertions are the lines its parser keys on (URL_RE / PROMPT_RE / INVALID_RE).
    const drive = (args: string[]) => new Promise<string>((resolve) => {
      const term = pty.spawn(CLAUDE, ['auth', 'login', ...args], { name: 'xterm-256color', cols: 120, rows: 30, cwd: home, env: { ...childEnv(), HOME: home } });
      let output = '';
      let pasted = false;
      const finish = () => { term.kill('SIGTERM'); resolve(output.replace(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007|\u001b[=>]|\r/g, '')); };
      const timer = setTimeout(finish, 45_000);
      term.onData((d) => {
        output += d;
        if (!pasted && /Paste code here/.test(output)) { pasted = true; setTimeout(() => term.write('not-a-real-code\r'), 300); }
        if (pasted && /Invalid code/.test(output)) { clearTimeout(timer); finish(); }
      });
      term.onExit(() => { clearTimeout(timer); finish(); });
    });
    try {
      const console_ = await drive(['--console']);
      expect(console_).toMatch(/If the browser didn't open, visit: https:\/\/platform\.claude\.com\/oauth\/authorize\?/);
      expect(console_).toMatch(/Paste code here/);
      expect(console_).toMatch(/Invalid code\. Please make sure the full code was copied\./);
      const claudeai = await drive(['--claudeai']);
      expect(claudeai).toMatch(/If the browser didn't open, visit: https:\/\/claude\.com\/cai\/oauth\/authorize\?/);
      expect(claudeai).toMatch(/Paste code here/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it('`auth logout` asks nothing, reports nothing worth believing, and removes both shapes of credential', async () => {
    // The chat signs the workspace out with this command, so what has to hold
    // is: no prompt (it runs as a plain child process, not in a pty), and
    // afterwards `auth status` says logged out. Its own output and exit code
    // are deliberately NOT trusted — it prints success and exits 0 even with
    // nothing to remove, which is asserted here so a future CLI that starts
    // asking a question, or starts failing quietly, is caught.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-logout-'));
    const env = { ...childEnv(), HOME: home };
    const loggedIn = (): boolean => {
      let out = '';
      try {
        out = execFileSync(CLAUDE, ['auth', 'status', '--json'], { encoding: 'utf8', env, timeout: 30_000 });
      } catch (err) {
        out = String((err as { stdout?: string }).stdout ?? '');
      }
      return (JSON.parse(out) as { loggedIn: boolean }).loggedIn;
    };
    // stdin is a pipe and nothing is ever written to it: a command that waited
    // for an answer would hang here, not pass.
    const logout = (): string => execFileSync(CLAUDE, ['auth', 'logout'], { encoding: 'utf8', env, timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      expect(logout()).toMatch(/logged out/i);
      expect(loggedIn()).toBe(false);

      // (1) A Claude subscription sign-in: an OAuth blob in ~/.claude/.credentials.json.
      fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: fakeClaudeOauthToken('oat'), refreshToken: fakeClaudeOauthToken('ort'), expiresAt: 4102444800000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' },
      }));
      expect(loggedIn()).toBe(true);
      logout();
      expect(loggedIn()).toBe(false);
      expect(fs.existsSync(path.join(home, '.claude', '.credentials.json'))).toBe(false);

      // (2) A Console sign-in: a managed API key in ~/.claude.json, which is
      // what `auth status` reports as `apiKeySource: "/login managed key"`.
      const config = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
        ...config,
        primaryApiKey: `sk-ant-api03-CONTRACT${'A'.repeat(80)}`,
        oauthAccount: { accountUuid: '00000000-0000-4000-8000-000000000001', emailAddress: 'contract@example.invalid', organizationUuid: '00000000-0000-4000-8000-000000000002', organizationName: 'Contract Org' },
      }));
      expect(loggedIn()).toBe(true);
      logout();
      expect(loggedIn()).toBe(false);
      const after = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as Record<string, unknown>;
      expect(after.primaryApiKey).toBeUndefined();
      expect(after.oauthAccount).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it('takes up messages still queued at a turn\'s end as one turn: each echoed alone, the last carrying the batch', async () => {
    const s = new Session(['--session-id', randomUUID(), '--model', 'haiku'], cwd);
    try {
      const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
      const text = (uuid: string, t: string) => s.send({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text: t }] } });
      text(first, 'Write a 300-word story about a lighthouse. Use no tools.');
      // Mid-reply: no tool boundary left to take them up, so they wait for the turn's end.
      await s.wait((e) => e.type === 'stream_event');
      text(second, 'Reply with exactly: ONE');
      text(third, 'and TWO');
      await s.wait((e) => e.type === 'user' && e.uuid === third, 90_000);
      const echoes = s.events.filter((e) => e.type === 'user' && e.isReplay === true);
      const content = (uuid: string) => (echoes.find((e) => e.uuid === uuid)!.message as { content: unknown }).content;
      expect(content(second)).toEqual([{ type: 'text', text: 'Reply with exactly: ONE' }]);
      expect(content(third)).toEqual([{ type: 'text', text: 'Reply with exactly: ONE\n' }, { type: 'text', text: 'and TWO' }]);
    } finally {
      s.kill();
    }
  }, 120_000);

  it('accepts a base64 image block in a user turn', async () => {
    const s = new Session(['--session-id', randomUUID()], cwd);
    try {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
      s.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Describe this image in a few words.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] } });
      const result = await s.wait((e) => e.type === 'result', 90_000);

      // The contract is that the CLI ACCEPTS and transports an image block —
      // not what the model calls the colour. Asserting /red/i on a 1x1 pixel
      // made this fail whenever the model said "Orange", which is a fact about
      // model vocabulary and nothing to do with the CLI.
      //
      // The discriminator that does test the contract: had the block been
      // rejected or dropped, the turn would either error or the model would
      // say it cannot see an image. A successful turn that describes something
      // is the evidence.
      expect(result.subtype).toBe('success');
      expect(result.is_error).toBeFalsy();
      const answer = String(result.result).trim();
      expect(answer.length).toBeGreaterThan(0);
      expect(answer).not.toMatch(/\b(no|not|cannot|can't|don't|didn't|unable to)\b[^.]{0,40}\b(image|attach|see|receiv|provid)/i);
    } finally {
      s.kill();
    }
  }, 120_000);

  /**
   * The interactive question tool. Every assertion here is load-bearing: the
   * chat's whole question surface is built on the flag that turns the tool on,
   * the control request that carries the ask, and the exact prose the CLI
   * writes into the transcript when it is answered (the transcript keeps the
   * ORIGINAL input, so that prose is the only durable record of what was
   * chosen — see packages/ui/src/claudeCode/questions.ts).
   */
  it('offers AskUserQuestion only when a permission-prompt host is declared', async () => {
    const bare = new Session(['--session-id', randomUUID()], cwd);
    const withHost = new Session(['--session-id', randomUUID(), '--permission-prompt-tool', 'stdio'], cwd);
    try {
      // With --input-format stream-json the CLI emits nothing until a turn
      // starts, so each session is nudged and its init event read.
      bare.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Reply with exactly: OK' }] } });
      withHost.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Reply with exactly: OK' }] } });
      const bareInit = await bare.wait((e) => e.type === 'system' && e.subtype === 'init', 60_000);
      const hostInit = await withHost.wait((e) => e.type === 'system' && e.subtype === 'init', 60_000);

      // This is the bug the question surface exists to fix: without the flag
      // the model is not given the tool at all, so it cannot ask.
      expect(bareInit.tools as string[]).not.toContain('AskUserQuestion');
      expect(hostInit.tools as string[]).toContain('AskUserQuestion');
      expect(help).toContain('--permission-prompt-tool');
    } finally {
      bare.kill();
      withHost.kill();
    }
  }, 180_000);

  it('asks over a can_use_tool control request, and reports the answer in prose we can read back', async () => {
    const s = new Session(['--session-id', randomUUID(), '--permission-prompt-tool', 'stdio'], cwd);
    try {
      s.send({
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'text',
            text: 'Use AskUserQuestion to ask me two questions, each with several options: one about my favourite colour and one about my favourite animal. Ask now, nothing else.',
          }],
        },
      });

      const request = await s.wait(
        (e) => e.type === 'control_request' && (e.request as { subtype?: string })?.subtype === 'can_use_tool',
        90_000,
      );
      const ask = request.request as { tool_name: string; tool_use_id: string; requires_user_interaction?: boolean; input: { questions: Array<{ question: string; header?: string; multiSelect?: boolean; options: Array<{ label: string; description?: string }> }> } };
      expect(ask.tool_name).toBe('AskUserQuestion');
      expect(typeof request.request_id).toBe('string');
      expect(ask.tool_use_id).toMatch(/^toolu_/);
      // The flag that tells a host "this tool's own card IS the interaction".
      expect(ask.requires_user_interaction).toBe(true);
      expect(ask.input.questions.length).toBeGreaterThanOrEqual(2);
      for (const question of ask.input.questions) {
        expect(typeof question.question).toBe('string');
        expect(question.options.length).toBeGreaterThanOrEqual(2);
        for (const option of question.options) expect(typeof option.label).toBe('string');
      }
      // The tool_use block reaches the stream first, which is what the chat
      // renders the question from; the control request only makes it answerable.
      const toolUse = s.events.find((e) => e.type === 'assistant' && (e.message as { content?: Array<{ type: string; id?: string }> })?.content?.some((b) => b.type === 'tool_use' && b.id === ask.tool_use_id));
      expect(toolUse).toBeDefined();

      // Answer it the way the manager does: allow, with the answers merged
      // into the tool's own input, keyed by question TEXT.
      const answers: Record<string, string | string[]> = {};
      for (const question of ask.input.questions) {
        answers[question.question] = question.multiSelect
          ? question.options.slice(0, 2).map((o) => o.label)
          : question.options[0].label;
      }
      s.send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
          response: { behavior: 'allow', updatedInput: { ...ask.input, answers } },
        },
      });

      const toolResult = await s.wait(
        (e) => e.type === 'user' && Array.isArray((e.message as { content?: unknown })?.content) &&
          ((e.message as { content: Array<{ type: string; tool_use_id?: string }> }).content).some((b) => b.type === 'tool_result' && b.tool_use_id === ask.tool_use_id),
        90_000,
      );
      const block = ((toolResult.message as { content: Array<{ type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }> }).content)
        .find((b) => b.type === 'tool_result' && b.tool_use_id === ask.tool_use_id)!;
      expect(block.is_error).toBeFalsy();
      const text = String(block.content);
      // The wording questions.ts parses. If this changes, the chat stops being
      // able to say what a past question was answered with.
      expect(text).toMatch(/(Your questions have been answered|The user answered):/);
      for (const question of ask.input.questions) {
        const chosen = answers[question.question];
        expect(text).toContain(`"${question.question}"="${Array.isArray(chosen) ? chosen.join(',') : chosen}"`);
      }
    } finally {
      s.kill();
    }
  }, 180_000);
});
