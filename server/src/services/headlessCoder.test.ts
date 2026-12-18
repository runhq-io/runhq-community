import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildClaudeArgs,
  buildCodexArgs,
  codexTomlKey,
  codexTomlString,
  extractJsonObject,
  renderCodexPrompt,
  runHeadlessCoder,
  READONLY_CLAUDE_TOOLS,
  spawnCollect,
  spawnLines,
  subscriptionEnv,
  HeadlessCoderAbortedError,
  HeadlessCoderError,
  HeadlessCoderUnconfinableError,
  parseCodexFeatures,
  WRITE_CLAUDE_TOOLS,
} from './headlessCoder.js';
import { writeCodexGateway } from './codexSessions/codexGateway.js';

/**
 * The cost guarantee, in one test.
 *
 * `ANTHROPIC_API_KEY` is a normal part of a workspace's environment (the
 * Operator requires it). Claude Code prefers it over the claude.ai login —
 * "takes precedence", in its own words — so a headless audit that inherited the
 * parent env unchanged would authenticate as a metered API client and bill every
 * single audit to the Anthropic API. It would still return a perfectly good
 * verdict, which is what makes this dangerous: nothing looks broken, the bill
 * just never drops. Removing the CLI engine's whole reason to exist would be a
 * silent, invisible regression, so it is pinned here.
 */
describe('subscriptionEnv', () => {
  it('strips every var that would redirect a coder CLI onto metered billing', () => {
    const env = subscriptionEnv({
      ANTHROPIC_API_KEY: 'sk-ant-xxx',
      ANTHROPIC_AUTH_TOKEN: 't',
      ANTHROPIC_BASE_URL: 'https://example.com',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      OPENAI_API_KEY: 'sk-xxx',
      OPENAI_BASE_URL: 'https://example.com',
    });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(env.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENAI_BASE_URL).toBeUndefined();
  });

  it('keeps everything else — the CLI still needs HOME to find its login', () => {
    const env = subscriptionEnv({ HOME: '/root', PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-xxx' });
    expect(env.HOME).toBe('/root');
    expect(env.PATH).toBe('/usr/bin');
  });

  it('does not mutate the parent environment', () => {
    const parent = { ANTHROPIC_API_KEY: 'sk-ant-xxx' };
    subscriptionEnv(parent);
    expect(parent.ANTHROPIC_API_KEY).toBe('sk-ant-xxx'); // the Operator still needs it
  });

  it('repairs a broken HOME so the CLI can find its OAuth login', () => {
    // The server process can inherit HOME='/' (workspace image quirk: /root is
    // symlinked to the persistent /app/data/home) — under which claude/codex
    // look in /.claude, /.codex and fail "not authenticated". subscriptionEnv
    // repairs it to the real account home.
    const realHome = os.userInfo().homedir;
    expect(subscriptionEnv({ HOME: '/' }).HOME).toBe(realHome);
    expect(subscriptionEnv({ PATH: '/usr/bin' }).HOME).toBe(realHome); // HOME unset
    // A valid HOME is left untouched.
    expect(subscriptionEnv({ HOME: '/app/data/home' }).HOME).toBe('/app/data/home');
  });
});

/**
 * The schema flags (`claude --json-schema`, `codex exec --output-schema`) make
 * bare JSON the norm, so the fast path is what matters. The fallbacks exist
 * because failing an entire audit over a stray code fence is a worse outcome
 * than tolerating one.
 */
describe('extractJsonObject', () => {
  it('parses a bare JSON object — the shape the schema flags produce', () => {
    expect(extractJsonObject('{"verdict":"pass","issues":[]}'))
      .toEqual({ verdict: 'pass', issues: [] });
  });

  it('tolerates surrounding whitespace', () => {
    expect(extractJsonObject('\n  {"a":1}\n ')).toEqual({ a: 1 });
  });

  it('unwraps a ```json fence', () => {
    expect(extractJsonObject('```json\n{"verdict":"fail"}\n```')).toEqual({ verdict: 'fail' });
  });

  it('unwraps an unlabelled fence', () => {
    expect(extractJsonObject('```\n{"verdict":"fail"}\n```')).toEqual({ verdict: 'fail' });
  });

  it('finds the object when the model let a sentence lead', () => {
    expect(extractJsonObject('Here is the audit:\n{"verdict":"pass","summary":"ok"}\nDone.'))
      .toEqual({ verdict: 'pass', summary: 'ok' });
  });

  it('spans nested braces rather than stopping at the first }', () => {
    expect(extractJsonObject('prose {"a":{"b":[1,2]},"c":3} trailing'))
      .toEqual({ a: { b: [1, 2] }, c: 3 });
  });

  it('returns null on output with no JSON object in it', () => {
    expect(extractJsonObject('I was unable to review this diff.')).toBeNull();
    expect(extractJsonObject('')).toBeNull();
    expect(extractJsonObject('   ')).toBeNull();
  });

  /**
   * A bare array is not a result: every caller expects a keyed object, and
   * returning one here would blow up in the sanitizer instead of surfacing as a
   * clean "no parseable result" error.
   */
  it('rejects a top-level array or scalar', () => {
    expect(extractJsonObject('[1,2,3]')).toBeNull();
    expect(extractJsonObject('"just a string"')).toBeNull();
    expect(extractJsonObject('42')).toBeNull();
  });

  it('returns null on truncated / malformed JSON rather than half an object', () => {
    expect(extractJsonObject('{"verdict":"pass","issues":[')).toBeNull();
  });
});

describe('headless coder args', () => {
  const run = {
    callSource: 'pr_audit' as const,
    kind: 'claude' as const,
    prompt: 'review this diff',
    schema: { type: 'object' },
    cwd: '/repo',
    model: 'claude-opus-4-8',
    effort: 'high',
  };

  it('passes Claude model and thinking effort through CLI flags', () => {
    const args = buildClaudeArgs(run);
    expect(args).toContain('--model');
    expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-4-8');
    expect(args).toContain('--effort');
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
  });

  it('passes Codex model and reasoning effort through CLI config', () => {
    const args = buildCodexArgs({ ...run, kind: 'codex', model: 'gpt-5.6-sol' }, '/tmp/schema.json', '/tmp/out.txt');
    expect(args).toContain('--model');
    expect(args[args.indexOf('--model') + 1]).toBe('gpt-5.6-sol');
    expect(args).toContain('-c');
    expect(args[args.indexOf('-c') + 1]).toBe('model_reasoning_effort="high"');
  });

  it('disables all tools by default (tools unset → --tools "")', () => {
    const args = buildClaudeArgs(run);
    const i = args.indexOf('--tools');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe(''); // single empty value = no tools
    // no read-tool names leaked in
    expect(args).not.toContain('Read');
  });

  it('tools:"none" is identical to the default (no tools)', () => {
    const args = buildClaudeArgs({ ...run, tools: 'none' });
    const i = args.indexOf('--tools');
    expect(args[i + 1]).toBe('');
  });

  it('tools:"readonly" passes the read-only Claude tool allowlist, not --tools ""', () => {
    const args = buildClaudeArgs({ ...run, tools: 'readonly' });
    const i = args.indexOf('--tools');
    expect(i).toBeGreaterThan(-1);
    // the values after --tools are the read allowlist, and none is the empty string
    expect(args.slice(i + 1)).toEqual(['Read', 'Grep', 'Glob', 'LS']);
    expect(args).not.toContain('');
  });

  it('Codex stays read-only sandboxed regardless of tools mode', () => {
    const none = buildCodexArgs({ ...run, kind: 'codex' }, '/s', '/o');
    const ro = buildCodexArgs({ ...run, kind: 'codex', tools: 'readonly' }, '/s', '/o');
    expect(none).toContain('read-only');
    expect(ro).toContain('read-only');
    // codex has no write sandbox in either mode
    expect(none).toEqual(ro);
  });

  /**
   * The prompt must NEVER be an argv element.
   *
   * Linux caps a single exec argument at 128 KiB (MAX_ARG_STRLEN). An audit
   * prompt carries the PR diff, truncated to MAX_PATCH_CHARS = 160,000 chars —
   * already past the cap — so `claude -p <prompt>` on any PR whose diff
   * approaches ~128 KiB dies at execve with E2BIG before the CLI even starts
   * (a 442 KB diff stored a "spawn E2BIG" audit error this way). The prompt travels on stdin, which has no such limit.
   */
  it('keeps the Claude prompt out of argv — it rides stdin past MAX_ARG_STRLEN', () => {
    const args = buildClaudeArgs(run);
    expect(args).not.toContain(run.prompt);
    expect(args).toContain('-p'); // still headless print mode
  });

  it('tells codex to read the prompt from stdin via the documented `-` argument', () => {
    const args = buildCodexArgs({ ...run, kind: 'codex' }, '/tmp/schema.json', '/tmp/out.txt');
    expect(args).not.toContain(run.prompt);
    expect(args[args.length - 1]).toBe('-');
  });
});

/**
 * Ticket e0100002 review: a prompt carrying untrusted text must not load the account's own MCP servers, settings, skills or
 * codex config — `isolated` turns all of those off.
 */
describe('an isolated run', () => {
  const base = { kind: 'claude' as const, callSource: 'pr_audit' as const, prompt: 'p', schema: { type: 'object' }, cwd: '/scratch', tools: 'none' as const };
  it('gives claude no MCP server, no settings and no skills', () => {
    const args = buildClaudeArgs({ ...base, isolated: true });
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--disable-slash-commands']));
    expect(args[args.indexOf('--mcp-config') + 1]).toBe('{"mcpServers":{}}');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
  });
  // As `codex features list` (codex-cli 0.159.0) prints them, trimmed.
  const LISTING = [
    'apps                                     stable             true',
    'browser_use                              stable             true',
    'computer_use                             stable             true',
    'in_app_browser                           stable             true',
    'js_repl                                  removed            false',
    'multi_agent                              stable             true',
    'plugins                                  stable             true',
    'shell_tool                               stable             true',
    'unified_exec                             stable             true',
    'view_image                               stable             true',
  ].join('\n');
  it('reads the features this codex knows from `codex features list`', () => {
    expect([...parseCodexFeatures(`${LISTING}\n`)]).toEqual(['apps', 'browser_use', 'computer_use', 'in_app_browser', 'js_repl', 'multi_agent', 'plugins', 'shell_tool', 'unified_exec', 'view_image']);
    expect(parseCodexFeatures('Error: something\n').size).toBe(0);
  });
  it('gives codex no user config, and no tool at all — not even its read-only shell, which could read its own credentials', () => {
    const args = buildCodexArgs({ ...base, kind: 'codex', isolated: true }, '/s', '/o', parseCodexFeatures(LISTING));
    expect(args).toContain('--ignore-user-config');
    const disabled = args.flatMap((a, i) => (a === '--disable' ? [args[i + 1]] : []));
    expect(disabled).toEqual(expect.arrayContaining(['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'computer_use', 'in_app_browser', 'multi_agent', 'view_image']));
    expect(args).toEqual(expect.arrayContaining(['-c', 'web_search="disabled"']));
  });
  // Review N4: codex refuses to start on a feature name it does not know ("Unknown feature flag"), so one renamed
  // or added in another version would fail every run. Only the features this codex lists are named.
  it('names only features this codex knows, so another codex version still starts', () => {
    const args = buildCodexArgs({ ...base, kind: 'codex', isolated: true }, '/s', '/o', new Set(['shell_tool', 'apps']));
    expect(args.flatMap((a, i) => (a === '--disable' ? [args[i + 1]] : []))).toEqual(['shell_tool', 'apps']);
  });
  it('refuses to run isolated on a codex whose shell cannot be named, so cannot be turned off', () => {
    expect(() => buildCodexArgs({ ...base, kind: 'codex', isolated: true }, '/s', '/o', new Set(['apps', 'plugins']))).toThrow(HeadlessCoderUnconfinableError);
    expect(() => buildCodexArgs({ ...base, kind: 'codex', isolated: true }, '/s', '/o')).toThrow(HeadlessCoderUnconfinableError);
  });
  it('changes nothing for a run that is not isolated', () => {
    expect(buildClaudeArgs(base)).not.toContain('--strict-mcp-config');
    expect(buildCodexArgs({ ...base, kind: 'codex' }, '/s', '/o')).not.toContain('--ignore-user-config');
  });
});

/** A run handed a `wrap` is spawned as the wrapper says (the sandbox), and codex's files go in its scratch dir, which the sandbox binds. */
describe('a wrapped run', () => {
  it('spawns the wrapped command, with codex\'s schema and answer in the given scratch dir', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap-'));
    const seen: Array<{ command: string; args: string[]; cwd: string }> = [];
    const out = await runHeadlessCoder({
      callSource: 'pr_audit',
      kind: 'codex', prompt: 'p', schema: { type: 'object' }, cwd: scratch, tools: 'none', scratchDir: scratch, timeoutMs: 10_000,
      // Stands in for bwrap: records the spawn, then writes the answer where codex would.
      wrap: (spawn) => {
        seen.push(spawn);
        const outPath = spawn.args[spawn.args.indexOf('--output-last-message') + 1]!;
        return { command: '/bin/sh', args: ['-c', `cat > /dev/null; printf '{"ok":true}' > ${outPath}`], cwd: spawn.cwd };
      },
    });
    expect(out).toEqual({ ok: true });
    expect(seen[0]!.command).toBe('codex');
    expect(seen[0]!.args[seen[0]!.args.indexOf('--output-schema') + 1]!.startsWith(scratch)).toBe(true);
  });

  it('asks this codex which features it knows before an isolated run, and disables those', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap-'));
    const seen: string[][] = [];
    await runHeadlessCoder({
      callSource: 'pr_audit',
      kind: 'codex', prompt: 'p', schema: { type: 'object' }, cwd: scratch, tools: 'none', scratchDir: scratch, timeoutMs: 10_000, isolated: true,
      listCodexFeatures: async () => new Set(['shell_tool', 'plugins']),
      wrap: (spawn) => {
        seen.push(spawn.args);
        const outPath = spawn.args[spawn.args.indexOf('--output-last-message') + 1]!;
        return { command: '/bin/sh', args: ['-c', `cat > /dev/null; printf '{"ok":true}' > ${outPath}`], cwd: spawn.cwd };
      },
    });
    expect(seen[0]!.flatMap((a, i) => (a === '--disable' ? [seen[0]![i + 1]] : []))).toEqual(['shell_tool', 'plugins']);
  });

  // Ticket e0100007: an isolated claude loads no settings, so on RunHQ pool it ran signed out ("Not logged in").
  it('hands an isolated claude the RunHQ pool keys, from a file in the scratch dir the sandbox binds', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap-'));
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
    fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://api.example/inference', ANTHROPIC_AUTH_TOKEN: 'pool-token', OTHER: 'x' },
      hooks: { PreToolUse: [] },
    }));
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    let args: string[] = [];
    let handed: unknown = null;
    try {
      await runHeadlessCoder({
        callSource: 'pr_audit',
        kind: 'claude', prompt: 'p', schema: { type: 'object' }, cwd: scratch, tools: 'none', scratchDir: scratch, timeoutMs: 10_000, isolated: true,
        wrap: (spawn) => {
          args = spawn.args;
          handed = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8'));
          return { command: '/bin/sh', args: ['-c', `cat > /dev/null; printf '%s' '{"type":"result","is_error":false,"result":"{}"}'`], cwd: spawn.cwd };
        },
      });
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      fs.rmSync(configDir, { recursive: true, force: true });
    }
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--settings') + 1]!.startsWith(scratch)).toBe(true);
    expect(args.some((a) => a.includes('pool-token'))).toBe(false);
    expect(handed).toEqual({ env: { ANTHROPIC_BASE_URL: 'https://api.example/inference', ANTHROPIC_AUTH_TOKEN: 'pool-token' } });
    expect(fs.readdirSync(scratch)).toEqual([]);
  });

  // The Codex counterpart: an isolated codex loads no config.toml, where the RunHQ pool's provider is.
  it('hands an isolated codex the RunHQ pool provider, its token in the environment and never on argv', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap-'));
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-'));
    writeCodexGateway(codexHome, { baseUrl: 'https://api.example/api/inference/openai/v1', token: 'pool-token' });
    const saved = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    let args: string[] = [];
    let out: unknown;
    try {
      out = await runHeadlessCoder({
        callSource: 'pr_audit',
        kind: 'codex', prompt: 'p', schema: { type: 'object' }, cwd: scratch, tools: 'none', scratchDir: scratch, timeoutMs: 10_000, isolated: true,
        listCodexFeatures: async () => new Set(['shell_tool']),
        wrap: (spawn) => {
          args = spawn.args;
          const outPath = spawn.args[spawn.args.indexOf('--output-last-message') + 1]!;
          // Answers with the token codex would read through `env_key`.
          return { command: '/bin/sh', args: ['-c', `cat > /dev/null; printf '{"token":"%s"}' "$RUNHQ_CODEX_GATEWAY_TOKEN" > ${outPath}`], cwd: spawn.cwd };
        },
      });
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
      fs.rmSync(codexHome, { recursive: true, force: true });
    }
    expect(args).toContain('--ignore-user-config');
    expect(args).toEqual(expect.arrayContaining(['-c', 'model_provider="runhq"', '-c', 'model_providers.runhq.base_url="https://api.example/api/inference/openai/v1"', '-c', 'model_providers.runhq.env_key="RUNHQ_CODEX_GATEWAY_TOKEN"']));
    expect(args.indexOf('model_provider="runhq"')).toBeLessThan(args.lastIndexOf('-'));
    expect(args.some((a) => a.includes('pool-token'))).toBe(false);
    expect(out).toEqual({ token: 'pool-token' });
  });

  it('hands a codex that reads its config.toml nothing: the provider is there', () => {
    const gateway = { baseUrl: 'https://api.example/api/inference/openai/v1', token: 'pool-token' };
    const run = { kind: 'codex' as const, callSource: 'pr_audit' as const, prompt: 'p', schema: {}, cwd: '/scratch', tools: 'none' as const };
    expect(buildCodexArgs(run, '/s', '/o', undefined, gateway)).not.toContain('model_provider="runhq"');
  });

  // The usage ledger reads what a run is for from `X-Call-Source` (coderUsageAttribution.ts): an isolated run loads
  // no settings, but its environment — the variable Claude Code reads its custom headers from — still reaches it.
  it('tells the usage ledger what an isolated claude run is for, keeping the workspace\'s own custom headers', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap-'));
    const seenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'seen-')), 'headers');
    const saved = process.env.ANTHROPIC_CUSTOM_HEADERS;
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'X-Team: blue\nx-call-source: stale';
    try {
      await runHeadlessCoder({
        callSource: 'pr_audit',
        kind: 'claude', prompt: 'p', schema: { type: 'object' }, cwd: scratch, tools: 'none', scratchDir: scratch, timeoutMs: 10_000, isolated: true,
        wrap: (spawn) => ({
          command: '/bin/sh',
          args: ['-c', `cat > /dev/null; printf '%s' "$ANTHROPIC_CUSTOM_HEADERS" > ${seenFile}; printf '%s' '{"type":"result","is_error":false,"result":"{}"}'`],
          cwd: spawn.cwd,
        }),
      });
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_CUSTOM_HEADERS;
      else process.env.ANTHROPIC_CUSTOM_HEADERS = saved;
    }
    expect(fs.readFileSync(seenFile, 'utf8')).toBe('X-Team: blue\nX-Call-Source: pr_audit');
  });

  it('runs nothing when the shell cannot be turned off', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap-'));
    const wrap = vi.fn((spawn: { command: string; args: string[]; cwd: string }) => spawn);
    await expect(runHeadlessCoder({
      callSource: 'pr_audit',
      kind: 'codex', prompt: 'p', schema: { type: 'object' }, cwd: scratch, tools: 'none', scratchDir: scratch, timeoutMs: 10_000, isolated: true,
      listCodexFeatures: async () => new Set(['apps']), wrap,
    })).rejects.toThrow(HeadlessCoderUnconfinableError);
    expect(wrap).not.toHaveBeenCalled();
  });
});

describe('spawnCollect', () => {
  /**
   * The direct regression test for the E2BIG audit failure: input the size of a
   * truncated PR-diff prompt (larger than the 128 KiB argv cap) must reach the
   * child intact. `cat` echoes stdin, so stdout proves byte-for-byte delivery.
   */
  it('delivers input larger than the kernel argv cap through stdin', async () => {
    const input = 'x'.repeat(200_000);
    const result = await spawnCollect('cat', [], process.cwd(), 30_000, input);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(input);
  });

  /**
   * Node defers only a handful of spawn errnos (ENOENT, EACCES, …) to the
   * 'error' event; the rest — E2BIG among them — THROW synchronously from
   * spawn(). Un-caught, that rejection bypasses the `Could not run` wrapper and
   * stores a bare errno ("spawn E2BIG") as the audit error, which is exactly
   * what production showed. Both failure paths must produce the same wrapped,
   * diagnosable HeadlessCoderError.
   */
  it('wraps a synchronous spawn errno the same as an async one', async () => {
    // A >128 KiB argv element forces the synchronous E2BIG throw.
    await expect(spawnCollect('echo', ['y'.repeat(200_000)], process.cwd(), 30_000))
      .rejects.toThrow(HeadlessCoderError);
    await expect(spawnCollect('echo', ['y'.repeat(200_000)], process.cwd(), 30_000))
      .rejects.toThrow(/Could not run `echo`: spawn E2BIG/);
  });

  it('wraps an async spawn errno (missing binary) as before', async () => {
    await expect(spawnCollect('definitely-not-a-real-binary-9x7', [], process.cwd(), 30_000, 'hi'))
      .rejects.toThrow(/Could not run `definitely-not-a-real-binary-9x7`/);
  });

  /**
   * Cancellation has to reach the PROCESS, not just the promise. A coder CLI
   * bills the workspace's subscription for as long as it lives, so a "Stop" that
   * only stopped awaiting would keep spending money on an answer nobody reads.
   * The child here removes its marker file on SIGTERM — the marker vanishing is
   * proof the signal was delivered, not that we stopped listening.
   */
  it('kills the child when the caller aborts', async () => {
    const marker = path.join(os.tmpdir(), `runhq-abort-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const ac = new AbortController();
    // The child reports its own pid, then BECOMES the sleep (`exec`), so the pid
    // we watch is the process that must die — no orphan hiding behind a shell.
    const run = spawnCollect(
      'sh',
      ['-c', `echo $$ > "${marker}"; exec sleep 30`],
      process.cwd(),
      30_000,
      undefined,
      ac.signal,
    );

    await until(() => readPid(marker) > 0);
    const pid = readPid(marker);
    expect(alive(pid)).toBe(true);

    ac.abort();

    await expect(run).rejects.toThrow(HeadlessCoderAbortedError);
    await expect(run).rejects.toThrow(/`sh` was cancelled/);
    await until(() => !alive(pid)); // …and the process is really gone
    fs.rmSync(marker, { force: true });
  });

  it('never spawns at all when the signal is already aborted', async () => {
    const marker = path.join(os.tmpdir(), `runhq-abort-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const ac = new AbortController();
    ac.abort();

    await expect(spawnCollect('sh', ['-c', `: > "${marker}"`], process.cwd(), 30_000, undefined, ac.signal))
      .rejects.toThrow(HeadlessCoderAbortedError);

    await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(marker)).toBe(false);
  });

  /** Callers catch `HeadlessCoderError`; a cancellation must not slip past them. */
  it('reports cancellation as a HeadlessCoderError subclass', () => {
    const err = new HeadlessCoderAbortedError('cancelled');
    expect(err).toBeInstanceOf(HeadlessCoderError);
    expect(err.name).toBe('HeadlessCoderAbortedError');
  });
});

/** Poll until `check()` holds, or throw well before the test timeout. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition never held');
}

const readPid = (file: string): number =>
  (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8').trim()) : NaN) || 0;

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/**
 * `'write'` is the tool mode the instrumentation pass needs: it must EDIT files
 * in a throwaway worktree, which neither `'none'` (no tools) nor `'readonly'`
 * (read-only allowlist / `codex --sandbox read-only`) permits.
 */
describe('spawnLines', () => {
  it('delivers each complete stdout line in order, the unterminated tail on close, and stderr whole', async () => {
    const lines: string[] = [];
    // Three complete lines across two writes, then a last line with no newline.
    const result = await spawnLines('sh', ['-c', 'printf "a\\nb"; printf "\\nc\\ntail"; echo oops >&2; exit 3'], process.cwd(), {
      timeoutMs: 30_000,
      onLine: (line) => lines.push(line),
    });
    expect(lines).toEqual(['a', 'b', 'c', 'tail']);
    expect(result.code).toBe(3);
    expect(result.stderr.trim()).toBe('oops');
    expect(result.timedOut).toBe(false);
  });

  it('feeds the input over stdin and streams what the child echoes', async () => {
    const lines: string[] = [];
    const result = await spawnLines('cat', [], process.cwd(), { timeoutMs: 30_000, input: 'one\ntwo\n', onLine: (line) => lines.push(line) });
    expect(lines).toEqual(['one', 'two']);
    expect(result.code).toBe(0);
  });

  it('kills a child that outlives the timeout and says so', async () => {
    const result = await spawnLines('sleep', ['30'], process.cwd(), { timeoutMs: 100, onLine: () => {} });
    expect(result.timedOut).toBe(true);
    expect(result.code).not.toBe(0);
  });

  it('rejects with the cancellation error when the caller aborts', async () => {
    const ac = new AbortController();
    const run = spawnLines('sleep', ['30'], process.cwd(), { timeoutMs: 30_000, signal: ac.signal, onLine: () => {} });
    setTimeout(() => ac.abort(), 50);
    await expect(run).rejects.toBeInstanceOf(HeadlessCoderAbortedError);
  });
});

describe('write tool mode', () => {
  const base = { kind: 'claude' as const, callSource: 'pr_audit' as const, prompt: 'p', schema: {}, cwd: '/tmp/wt' };

  it('gives claude an edit-capable tool allowlist', () => {
    const args = buildClaudeArgs({ ...base, tools: 'write' });
    const i = args.indexOf('--tools');
    expect(i).toBeGreaterThan(-1);
    expect(args.slice(i + 1)).toEqual([...WRITE_CLAUDE_TOOLS]);
    expect(WRITE_CLAUDE_TOOLS).toContain('Edit');
    expect(WRITE_CLAUDE_TOOLS).toContain('Write');
  });

  /**
   * The regression test for the bug that made this whole feature a no-op.
   *
   * `--tools … Edit Write` grants tool AVAILABILITY. It does not grant
   * PERMISSION: in `-p` mode an Edit call raises a permission request nobody
   * is there to answer, so it is denied — and the run still exits 0 with
   * `is_error: false` and a schema-valid result. The caller therefore sees a
   * SUCCESSFUL coder run over a tree that was never modified, and the only
   * visible symptom is the downstream detector reporting "still not
   * instrumented". `--permission-mode acceptEdits` auto-approves file edits
   * (and nothing else — Bash is not in the allowlist), and must be explicit:
   * relying on the host's `defaultMode` setting or on directory trust is not a
   * property this code controls.
   */
  it('grants claude edit PERMISSION, not just edit tool availability', () => {
    const args = buildClaudeArgs({ ...base, tools: 'write' });
    const i = args.indexOf('--permission-mode');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe('acceptEdits');
  });

  it('leaves the non-write claude argv byte-identical — no permission mode', () => {
    for (const tools of [undefined, 'none', 'readonly'] as const) {
      const args = buildClaudeArgs({ ...base, tools });
      expect(args).not.toContain('--permission-mode');
      expect(args).not.toContain('acceptEdits');
    }
  });

  it('gives codex a workspace-write sandbox', () => {
    const args = buildCodexArgs({ ...base, kind: 'codex', tools: 'write' }, '/tmp/s.json', '/tmp/o.txt');
    const i = args.indexOf('--sandbox');
    expect(args[i + 1]).toBe('workspace-write');
  });

  it('leaves codex read-only when tools are not write', () => {
    const args = buildCodexArgs({ ...base, kind: 'codex', tools: 'readonly' }, '/tmp/s.json', '/tmp/o.txt');
    expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only');
  });
});

/**
 * A headless run that reaches OUR tools: the assistant's coder engine hands
 * the CLI a stdio MCP server (the loopback shim), a system prompt of its own,
 * and — for claude — a couple of extra built-ins. Each CLI spells these
 * differently, and claude's spelling has a trap: `--allowedTools` and `--tools`
 * are BOTH variadic, so whichever comes last must be the one whose values are
 * meant to run to the end of argv, and `--allowedTools` must be terminated by
 * the next flag rather than by accident.
 */
describe('mcp servers, appended system prompt, extra tools', () => {
  const shim = { runhq: { command: 'node', args: ['/shim.js'], env: { A: '1' } } };

  it('claude args carry mcp config, allowlist and appended system prompt', () => {
    const args = buildClaudeArgs({
      callSource: 'pr_audit',
      kind: 'claude', prompt: 'p', schema: {}, cwd: '/x', tools: 'readonly',
      mcpServers: shim, appendSystemPrompt: 'SYS', extraClaudeTools: ['WebSearch'],
    });
    const i = args.indexOf('--mcp-config');
    expect(i).toBeGreaterThan(-1);
    expect(JSON.parse(args[i + 1])).toEqual({ mcpServers: shim });
    expect(args).toContain('--strict-mcp-config');
    const a = args.indexOf('--allowedTools');
    expect(a).toBeGreaterThan(-1);
    expect(args.slice(a + 1, a + 2)).toEqual(['mcp__runhq']);
    expect(args[args.indexOf('--append-system-prompt') + 1]).toBe('SYS');
    expect(args.slice(args.lastIndexOf('--tools') + 1)).toEqual([...READONLY_CLAUDE_TOOLS, 'WebSearch']);
  });

  it('terminates the variadic --allowedTools with the --tools flag, never with a tool name', () => {
    const args = buildClaudeArgs({
      callSource: 'pr_audit',
      kind: 'claude', prompt: 'p', schema: {}, cwd: '/x', tools: 'readonly',
      mcpServers: { runhq: shim.runhq, other: { command: 'x', args: [] } },
    });
    const a = args.indexOf('--allowedTools');
    expect(args.slice(a + 1, a + 3)).toEqual(['mcp__runhq', 'mcp__other']);
    expect(args[a + 3]).toBe('--tools');
    // --tools is the last flag, so its values are the last elements of argv.
    expect(args.lastIndexOf('--tools')).toBeGreaterThan(a);
  });

  it('does not widen a tool-less run: extra claude tools only apply to readonly/write', () => {
    const none = buildClaudeArgs({ callSource: 'pr_audit', kind: 'claude', prompt: 'p', schema: {}, cwd: '/x', extraClaudeTools: ['WebSearch'] });
    expect(none.slice(none.indexOf('--tools') + 1)).toEqual(['']);
    const write = buildClaudeArgs({ callSource: 'pr_audit', kind: 'claude', prompt: 'p', schema: {}, cwd: '/x', tools: 'write', extraClaudeTools: ['WebFetch'] });
    expect(write.slice(write.indexOf('--tools') + 1)).toEqual([...WRITE_CLAUDE_TOOLS, 'WebFetch']);
  });

  it('leaves the plain claude argv untouched when none of the options are set', () => {
    const args = buildClaudeArgs({ callSource: 'pr_audit', kind: 'claude', prompt: 'p', schema: {}, cwd: '/x', tools: 'readonly' });
    for (const flag of ['--mcp-config', '--strict-mcp-config', '--allowedTools', '--append-system-prompt']) {
      expect(args).not.toContain(flag);
    }
  });

  it('codex args register the mcp server through -c overrides', () => {
    const args = buildCodexArgs(
      { callSource: 'pr_audit', kind: 'codex', prompt: 'p', schema: {}, cwd: '/x', mcpServers: { runhq: { command: 'node', args: ['/shim.js'], env: { A: '1', B: 'x"y' } } } },
      '/s.json', '/o.txt',
    );
    expect(args).toContain('mcp_servers.runhq.command="node"');
    expect(args).toContain('mcp_servers.runhq.args=["/shim.js"]');
    expect(args).toContain('mcp_servers.runhq.env={A="1",B="x\\"y"}');
    // every override is a `-c` value, and the stdin marker still ends argv
    for (const v of args.filter((s) => s.startsWith('mcp_servers.'))) {
      expect(args[args.indexOf(v) - 1]).toBe('-c');
    }
    expect(args[args.length - 1]).toBe('-');
  });

  it('codex omits the env override when the server declares none', () => {
    const args = buildCodexArgs(
      { callSource: 'pr_audit', kind: 'codex', prompt: 'p', schema: {}, cwd: '/x', mcpServers: { runhq: { command: 'node', args: [] } } },
      '/s.json', '/o.txt',
    );
    expect(args).toContain('mcp_servers.runhq.args=[]');
    expect(args.some((s) => s.startsWith('mcp_servers.runhq.env='))).toBe(false);
  });

  it('quotes -c values as TOML basic strings (JSON string escaping is a valid subset)', () => {
    expect(codexTomlString('node')).toBe('"node"');
    expect(codexTomlString('x"y')).toBe('"x\\"y"');
    expect(codexTomlString('a\\b\n')).toBe('"a\\\\b\\n"');
  });

  it('keeps bare-safe TOML keys bare and quotes the rest', () => {
    expect(codexTomlKey('runhq')).toBe('runhq');
    expect(codexTomlKey('RUNHQ_ASSISTANT_URL')).toBe('RUNHQ_ASSISTANT_URL');
    expect(codexTomlKey('my server')).toBe('"my server"');
    expect(codexTomlKey('a.b')).toBe('"a.b"');
  });

  it('codex prompt carries the system prompt as an instructions block', () => {
    expect(renderCodexPrompt({ kind: 'codex', prompt: 'hi', schema: {}, cwd: '/x', appendSystemPrompt: 'S' }))
      .toBe('<instructions>\nS\n</instructions>\n\nhi');
  });

  it("a run's own system prompt replaces claude's (--system-prompt) and leads codex's instructions block", () => {
    const base = { kind: 'claude' as const, callSource: 'server_feature' as const, prompt: 'hi', schema: {}, cwd: '/x' };
    const args = buildClaudeArgs({ ...base, systemPrompt: 'ONLY THIS' });
    expect(args[args.indexOf('--system-prompt') + 1]).toBe('ONLY THIS');
    expect(args).not.toContain('--append-system-prompt');
    // Still ahead of the variadic --tools tail, which would swallow it.
    expect(args.indexOf('--system-prompt')).toBeLessThan(args.indexOf('--tools'));
    expect(buildClaudeArgs(base)).not.toContain('--system-prompt');
    expect(renderCodexPrompt({ ...base, kind: 'codex', systemPrompt: 'S', appendSystemPrompt: 'A' }))
      .toBe('<instructions>\nS\n\nA\n</instructions>\n\nhi');
  });

  it('codex prompt is the bare prompt when there is nothing to prepend', () => {
    expect(renderCodexPrompt({ kind: 'codex', prompt: 'hi', schema: {}, cwd: '/x' })).toBe('hi');
  });
});
