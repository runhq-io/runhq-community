import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCoderInTerminal, unsetMeteredAuthPrefix, type TerminalCoderHost, type TerminalCoderRun } from './terminalCoderRun.js';
import { HeadlessCoderError, HeadlessCoderSignInError, METERED_AUTH_ENV_VARS } from './headlessCoder.js';

/**
 * These tests run the REAL shell command the runner builds, against stub
 * `claude`/`codex` executables placed on PATH.
 *
 * Mocking the command string away would leave the part most likely to break
 * untested: this module's whole job is to compose a correct shell line —
 * quoting, `<` stdin redirection, the `tee` pipeline, `env -u` — and hand it to
 * a login shell. A stub that merely records the string proves nothing about
 * whether a shell would do the right thing with it. So the fake host executes
 * it with `bash --login -c`, exactly as `TerminalSessionManager` does in its
 * one-shot command mode, and the stubs report back what they actually received.
 */

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict'],
  properties: { verdict: { type: 'string' } },
};

/** Shell-driven tests spawn a login shell per case — well past the 5s default. */
const SHELL_TIMEOUT_MS = 30_000;

/** stream-json transcript ending in the result event `claude -p` would emit. */
const CLAUDE_TRANSCRIPT = [
  '{"type":"system","subtype":"init","session_id":"s1"}',
  '{"type":"assistant","message":{"content":[{"type":"text","text":"looking at the diff"}]}}',
  '{"type":"result","subtype":"success","is_error":false,"result":"{\\"verdict\\":\\"pass\\"}"}',
].join('\n');

interface Harness {
  host: TerminalCoderHost & { commands: string[] };
  /** Args the stub CLI was invoked with, one per line. */
  argsOf(kind: 'claude' | 'codex'): Promise<string[]>;
  /** The prompt the stub CLI read from stdin. */
  promptOf(kind: 'claude' | 'codex'): Promise<string>;
  dir: string;
}

async function makeHarness(opts: {
  claudeStdout?: string;
  codexResult?: string;
  /** Extra lines injected into the stub, e.g. to make it fail. */
  claudeExtra?: string;
} = {}): Promise<Harness> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coderrun-test-'));
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin);

  // Stub `claude`: records argv + the stdin prompt, then prints the transcript
  // on stdout — which the real command pipes through `tee`.
  await fs.writeFile(path.join(bin, 'claude'), [
    '#!/bin/bash',
    `printf '%s\\n' "$@" > ${JSON.stringify(path.join(dir, 'claude.args'))}`,
    `cat > ${JSON.stringify(path.join(dir, 'claude.prompt'))}`,
    // Proof the metered-auth vars are gone from the CLI's own environment.
    `printf '%s' "\${ANTHROPIC_API_KEY-<unset>}" > ${JSON.stringify(path.join(dir, 'claude.apikey'))}`,
    // What the run tells the usage ledger it is (coderUsageAttribution.ts).
    `printf '%s' "\${ANTHROPIC_CUSTOM_HEADERS-<unset>}" > ${JSON.stringify(path.join(dir, 'claude.headers'))}`,
    opts.claudeExtra ?? '',
    `cat ${JSON.stringify(path.join(dir, 'claude.stdout'))}`,
  ].join('\n'), { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'claude.stdout'), opts.claudeStdout ?? CLAUDE_TRANSCRIPT);

  // Stub `codex`: same, but writes its answer to the path given to
  // --output-last-message — which is how we prove that flag is wired.
  await fs.writeFile(path.join(bin, 'codex'), [
    '#!/bin/bash',
    `printf '%s\\n' "$@" > ${JSON.stringify(path.join(dir, 'codex.args'))}`,
    `cat > ${JSON.stringify(path.join(dir, 'codex.prompt'))}`,
    'out=""; prev=""',
    'for a in "$@"; do if [ "$prev" = "--output-last-message" ]; then out="$a"; fi; prev="$a"; done',
    'echo "reviewing the diff…"',
    `[ -n "$out" ] && printf '%s' ${JSON.stringify(opts.codexResult ?? '{"verdict":"fail"}')} > "$out"`,
    'exit 0',
  ].join('\n'), { mode: 0o755 });

  const emitter = new EventEmitter();
  const commands: string[] = [];
  const logs = new Map<string, string>();
  let n = 0;

  const host: TerminalCoderHost & { commands: string[] } = {
    commands,
    on: (e, l) => { emitter.on(e, l); return emitter; },
    off: (e, l) => { emitter.off(e, l); return emitter; },
    getCleanLog: (id) => logs.get(id) ?? null,
    close: () => { /* nothing to kill — the stub already ran to completion */ },
    createSession: (_agentId, options) => {
      const id = `terminal-${++n}`;
      commands.push(options.command!);
      // The one-shot PTY the real manager spawns, minus the PTY: same shell,
      // same --login, same single -c command string.
      //
      // The PATH export is INSIDE the command rather than in `env` because a
      // login shell re-sources /etc/profile and would put the real `claude` and
      // `codex` back in front of the stubs — which is correct in production and
      // ruinous in a test (an early draft of this file billed a real codex run).
      execFile('bash', ['--login', '-c', `export PATH=${JSON.stringify(bin)}:$PATH; ${options.command!}`], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
      }, (_err, stdout, stderr) => {
        logs.set(id, `${stdout}${stderr}`);
        emitter.emit('exit', id, 0);
      });
      return id;
    },
  };

  return {
    host,
    dir,
    // `printf '%s\n' "$@"` terminates every argument with a newline, so the
    // split leaves one trailing empty element to drop — and only that one.
    // Empty elements before it are REAL empty arguments (`--tools ''`), which is
    // exactly the assertion that would silently pass if they were filtered out.
    argsOf: async (kind) => (await fs.readFile(path.join(dir, `${kind}.args`), 'utf8')).split('\n').slice(0, -1),
    promptOf: (kind) => fs.readFile(path.join(dir, `${kind}.prompt`), 'utf8'),
  };
}

function baseRun(over: Partial<TerminalCoderRun> = {}): TerminalCoderRun {
  return {
    kind: 'claude',
    prompt: 'Review this PR.',
    schema: SCHEMA,
    cwd: os.tmpdir(),
    agentId: 'pr-audit:p1',
    label: 'PR audit #7',
    source: 'pr-audit',
    callSource: 'pr_audit',
    timeoutMs: 30_000,
    ...over,
  };
}

describe('runCoderInTerminal', () => {
  // Most cases here spawn a real login shell, which sources the system profile
  // before it runs anything — comfortably past vitest's 5s default.
  vi.setConfig({ testTimeout: SHELL_TIMEOUT_MS });

  let harness: Harness | null = null;

  beforeEach(() => { harness = null; });
  afterEach(async () => {
    if (harness) await fs.rm(harness.dir, { recursive: true, force: true });
  });

  it('drives claude through a login shell and parses the result the stream-json transcript carried', async () => {
    harness = await makeHarness();
    const out = await runCoderInTerminal(baseRun(), harness.host);

    expect(out).toEqual({ verdict: 'pass' });
    const args = await harness.argsOf('claude');
    expect(args).toContain('-p');
    // stream-json is the only print-mode format that emits anything before the
    // run ends — it is what makes the terminal worth opening.
    expect(args).toContain('stream-json');
    expect(args).toContain('--verbose');
    expect(args[args.indexOf('--json-schema') + 1]).toBe(JSON.stringify(SCHEMA));
    // The tool loop stays off: the review is a function of the prompt alone.
    expect(args[args.indexOf('--tools') + 1]).toBe('');
  });

  it('a read-only run (deploy audit) gets the read tools, the extra dirs, and none of the account\'s own config', async () => {
    harness = await makeHarness();
    const skillDir = path.join(harness.dir, 'skill dir');
    await runCoderInTerminal(baseRun({ tools: 'readonly', addDirs: [skillDir] }), harness.host);

    const args = await harness.argsOf('claude');
    // --tools is variadic and last: exactly the read-only allowlist, nothing swallowed.
    expect(args.slice(args.indexOf('--tools') + 1)).toEqual(['Read', 'Grep', 'Glob', 'LS']);
    // The path survives the shell intact (it has a space) and stops at --tools.
    expect(args.slice(args.indexOf('--add-dir') + 1, args.indexOf('--tools'))).toEqual([skillDir]);
    expect(args[args.indexOf('--mcp-config') + 1]).toBe(JSON.stringify({ mcpServers: {} }));
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args).toContain('--disable-slash-commands');
  });

  // Ticket e0100007: on RunHQ pool the sign-in IS the gateway keys in the user settings, which `--setting-sources ''`
  // drops — the deploy audit died "Not logged in · Please run /login" while every other coder ran on the pool.
  describe('on RunHQ pool (gateway keys in the CLI settings)', () => {
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    let configDir: string;
    beforeEach(async () => {
      configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coderrun-config-'));
      process.env.CLAUDE_CONFIG_DIR = configDir;
    });
    afterEach(async () => {
      if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      await fs.rm(configDir, { recursive: true, force: true });
    });
    const captureSettings = (dir: string): string =>
      `prev=""; for a in "$@"; do if [ "$prev" = "--settings" ]; then cat "$a" > ${JSON.stringify(path.join(dir, 'claude.settings'))}; stat -c %a "$a" > ${JSON.stringify(path.join(dir, 'claude.settings.mode'))}; fi; prev="$a"; done`;

    it('a read-only run is handed the pool keys, and nothing else of the account\'s settings', async () => {
      await fs.writeFile(path.join(configDir, 'settings.json'), JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'https://api.example/inference', ANTHROPIC_AUTH_TOKEN: 'pool-token', OTHER: 'x' },
        hooks: { PreToolUse: [] },
      }));
      harness = await makeHarness({ claudeExtra: '__CAPTURE__' });
      // The stub needs the harness dir, known only now.
      const stub = path.join(harness.dir, 'bin', 'claude');
      await fs.writeFile(stub, (await fs.readFile(stub, 'utf8')).replace('__CAPTURE__', captureSettings(harness.dir)));

      await runCoderInTerminal(baseRun({ tools: 'readonly' }), harness.host);

      const args = await harness.argsOf('claude');
      expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
      // A path, never the token itself on a command line.
      expect(args.some((a) => a.includes('pool-token'))).toBe(false);
      expect(JSON.parse(await fs.readFile(path.join(harness.dir, 'claude.settings'), 'utf8'))).toEqual({
        env: { ANTHROPIC_BASE_URL: 'https://api.example/inference', ANTHROPIC_AUTH_TOKEN: 'pool-token' },
      });
      expect((await fs.readFile(path.join(harness.dir, 'claude.settings.mode'), 'utf8')).trim()).toBe('600');
      // Scratch, gone with the run.
      await expect(fs.access(args[args.indexOf('--settings') + 1])).rejects.toThrow();
    });

    it('without the pool there is nothing to hand over', async () => {
      await fs.writeFile(path.join(configDir, 'settings.json'), JSON.stringify({ env: { OTHER: 'x' } }));
      harness = await makeHarness();
      await runCoderInTerminal(baseRun({ tools: 'readonly' }), harness.host);
      expect(await harness.argsOf('claude')).not.toContain('--settings');
    });
  });

  it('feeds the prompt on stdin rather than as an argument, so a large diff cannot hit E2BIG', async () => {
    harness = await makeHarness();
    // Comfortably past MAX_ARG_STRLEN (128 KiB), which is what killed audits of
    // large PRs when the prompt travelled as argv.
    const prompt = `Review this PR.\n${'x'.repeat(200_000)}`;
    await runCoderInTerminal(baseRun({ prompt }), harness.host);

    expect(await harness.promptOf('claude')).toBe(prompt);
    for (const arg of await harness.argsOf('claude')) expect(arg.length).toBeLessThan(10_000);
  });

  it('strips every metered-auth variable from the CLI environment', async () => {
    harness = await makeHarness();
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-survive';
    try {
      await runCoderInTerminal(baseRun(), harness.host);
      expect(await fs.readFile(path.join(harness.dir, 'claude.apikey'), 'utf8')).toBe('<unset>');
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    // …and the command says so for every var on the list, not just that one.
    for (const v of METERED_AUTH_ENV_VARS) expect(unsetMeteredAuthPrefix()).toContain(`-u ${v}`);
  });

  it('tells the usage ledger what the run is for, over the custom headers the terminal would otherwise send', async () => {
    harness = await makeHarness();
    const saved = process.env.ANTHROPIC_CUSTOM_HEADERS;
    // A terminal that is not a job's says `terminal` (TerminalSessionManager); this run is a PR audit's.
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'X-Team: blue\nX-Call-Source: terminal';
    try {
      await runCoderInTerminal(baseRun(), harness.host);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_CUSTOM_HEADERS;
      else process.env.ANTHROPIC_CUSTOM_HEADERS = saved;
    }
    expect(await fs.readFile(path.join(harness.dir, 'claude.headers'), 'utf8')).toBe('X-Team: blue\nX-Call-Source: pr_audit');
  }, SHELL_TIMEOUT_MS);

  it('publishes the terminal session before the run finishes, not after', async () => {
    harness = await makeHarness();
    const seen: string[] = [];
    let resolvedAt = -1;
    await runCoderInTerminal(
      baseRun({ onSession: (id) => { seen.push(id); resolvedAt = seen.length; } }),
      harness.host,
    );
    // The whole point of this path is that the id is available WHILE the review
    // runs — a session reported only on completion could never be watched.
    expect(seen).toEqual(['terminal-1']);
    expect(resolvedAt).toBe(1);
  });

  it('takes the result from the output file, not from the terminal bytes', async () => {
    // A transcript whose *displayed* form is mangled — CRLF from the PTY's
    // ONLCR, a trailing cursor-show escape, prose before the JSON — still parses,
    // because parsing never reads the terminal.
    harness = await makeHarness({ claudeStdout: `${CLAUDE_TRANSCRIPT}\n[?25h` });
    const out = await runCoderInTerminal(baseRun(), harness.host);
    expect(out).toEqual({ verdict: 'pass' });
  });

  it('drives codex with its own output-file flag and reads the answer back from it', async () => {
    harness = await makeHarness({ codexResult: '{"verdict":"fail","summary":"nope"}' });
    const out = await runCoderInTerminal(baseRun({ kind: 'codex', model: 'gpt-5.5', effort: 'high' }), harness.host);

    expect(out).toEqual({ verdict: 'fail', summary: 'nope' });
    const args = await harness.argsOf('codex');
    expect(args).toContain('--skip-git-repo-check');
    expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(args[args.indexOf('--model') + 1]).toBe('gpt-5.5');
    expect(args[args.indexOf('-c') + 1]).toBe('model_reasoning_effort="high"');
    expect(args).toContain('-'); // prompt read from stdin
    expect(await harness.promptOf('codex')).toBe('Review this PR.');
  });

  it('fails with the terminal tail when the CLI produced no result', async () => {
    harness = await makeHarness({ claudeStdout: 'Error: not authenticated. Run `claude /login`.' });
    await expect(runCoderInTerminal(baseRun(), harness.host)).rejects.toThrow(HeadlessCoderError);
    await expect(runCoderInTerminal(baseRun(), harness.host)).rejects.toThrow(/not authenticated/);
  });

  it('surfaces an error result event as a failure rather than an empty verdict', async () => {
    harness = await makeHarness({
      claudeStdout: '{"type":"result","is_error":true,"result":"usage limit reached"}',
    });
    await expect(runCoderInTerminal(baseRun(), harness.host)).rejects.toThrow(/usage limit reached/);
  });

  it('reports a login that expired and could not be renewed as a sign-in failure of claude', async () => {
    // What claude 2.1.331 streams when its stored login hit its time limit: the
    // tag on the synthetic assistant message is the only sign — the result has
    // no 401 and no "/login" wording.
    harness = await makeHarness({
      claudeStdout: [
        '{"type":"system","subtype":"init","session_id":"s1"}',
        '{"type":"assistant","error":"authentication_failed","message":{"model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"Failed to authenticate: this login reached its time limit and cannot be renewed."}]}}',
        '{"type":"result","subtype":"success","is_error":true,"api_error_status":null,"result":"Failed to authenticate: this login reached its time limit and cannot be renewed."}',
      ].join('\n'),
    });
    const err = await runCoderInTerminal(baseRun(), harness.host).catch((e) => e);
    expect(err).toBeInstanceOf(HeadlessCoderSignInError);
    expect(err.coder).toBe('claude');
    expect(err.message).toMatch(/Failed to authenticate/);
  }, SHELL_TIMEOUT_MS);

  it('does not read any other error result as a sign-in failure', async () => {
    harness = await makeHarness({
      claudeStdout: '{"type":"result","is_error":true,"api_error_status":429,"result":"usage limit reached"}',
    });
    const err = await runCoderInTerminal(baseRun(), harness.host).catch((e) => e);
    expect(err).toBeInstanceOf(HeadlessCoderError);
    expect(err).not.toBeInstanceOf(HeadlessCoderSignInError);
  }, SHELL_TIMEOUT_MS);

  it('kills the session and reports a timeout when the run overruns', async () => {
    const emitter = new EventEmitter();
    const closed: string[] = [];
    const host: TerminalCoderHost = {
      on: (e, l) => { emitter.on(e, l); return emitter; },
      off: (e, l) => { emitter.off(e, l); return emitter; },
      getCleanLog: () => '',
      close: (id) => { closed.push(id); },
      // A session that simply never exits — a wedged CLI.
      createSession: () => 'terminal-stuck',
    };

    await expect(runCoderInTerminal(baseRun({ timeoutMs: 25 }), host)).rejects.toThrow(/timed out after/);
    // The PTY must be killed, or a wedged CLI holds a terminal (and its process
    // subtree) for the life of the server.
    expect(closed).toEqual(['terminal-stuck']);
  });

  it('removes its scratch directory even when the run fails', async () => {
    const dirsBefore = (await fs.readdir(os.tmpdir())).filter((f) => f.startsWith('runhq-coder-'));
    const emitter = new EventEmitter();
    const host: TerminalCoderHost = {
      on: (e, l) => { emitter.on(e, l); return emitter; },
      off: (e, l) => { emitter.off(e, l); return emitter; },
      getCleanLog: () => '',
      close: () => {},
      createSession: () => { throw new Error('no terminals available'); },
    };
    await expect(runCoderInTerminal(baseRun(), host)).rejects.toThrow('no terminals available');
    const dirsAfter = (await fs.readdir(os.tmpdir())).filter((f) => f.startsWith('runhq-coder-'));
    expect(dirsAfter).toEqual(dirsBefore);
  });

  it('never sandboxes or job-scopes the session, which would hide the prompt file', async () => {
    harness = await makeHarness();
    const createSession = vi.spyOn(harness.host, 'createSession');
    await runCoderInTerminal(baseRun(), harness.host);
    // bwrap gives the shell a private empty /tmp; the prompt this run redirects
    // into stdin lives there, so a confined session could not read it.
    const options = createSession.mock.calls[0][1] as Record<string, unknown>;
    expect(options.projectId).toBeUndefined();
    expect(options.jobId).toBeUndefined();
  });
});
