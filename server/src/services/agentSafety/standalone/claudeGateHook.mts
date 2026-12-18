/**
 * claudeGateHook — Claude Code PreToolUse hook that turns RunHQ's approval
 * gates into the CLI's own permission ask.
 *
 * For a Bash call that pushes to a protected branch (or force-pushes, deletes
 * a remote branch, pushes --all/--mirror) or runs one of the project's
 * configured deploy commands, it answers `permissionDecision: "ask"`. The CLI
 * then asks — even in bypassPermissions mode (verified against claude
 * 2.1.348: an ask reaches `--permission-prompt-tool stdio` as a
 * `can_use_tool` control request) — and the chat shows its approval card
 * (claudeSessions/toolApproval.ts); a terminal `claude` shows its own dialog.
 * Anything else: no output, no opinion — the session's permission mode
 * decides as usual.
 *
 * This is a gate on the coder's TOOL CALLS. It cannot see a push made from a
 * script the agent writes and runs; branch protection on the git host is the
 * hard boundary, and the egress allowlist bounds where anything can go.
 *
 * STANDALONE: bound into sandboxes as a single file and run by `node`, so it
 * imports only node builtins.
 *
 * Usage (from --settings hooks): node claudeGateHook.mjs <base64url JSON config>
 *   config: { protectedBranches: string[] (globs, `*` = any run of non-`/`, `**` = anything),
 *             deployCommands: string[] (shell commands) }
 */
import { spawnSync } from 'node:child_process';

export interface GateConfig {
  protectedBranches: string[];
  deployCommands: string[];
}

export type GateVerdict = { ask: true; reason: string } | { ask: false };

// ---------------------------------------------------------------------------
// Shell words
// ---------------------------------------------------------------------------

/**
 * Split shell source into simple commands of unquoted words. Enough POSIX for
 * gating: quotes, backslashes, `;` `&&` `||` `|` `&` newlines, and `$(…)` /
 * backticks (their contents are analysed as commands of their own).
 */
export function simpleCommands(source: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'") {
      const close = source.indexOf("'", i + 1);
      const end = close === -1 ? source.length : close;
      word += source.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (ch === '"') {
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < source.length && '"\\$`'.includes(source[i + 1])) i++;
        word += source[i];
        i++;
      }
      inWord = true;
    } else if (ch === '\\' && i + 1 < source.length) {
      if (source[i + 1] !== '\n') {
        word += source[i + 1];
        inWord = true;
      }
      i++;
    } else if (ch === '$' && source[i + 1] === '(') {
      // Command substitution: its contents are commands too.
      let depth = 0;
      let j = i + 1;
      for (; j < source.length; j++) {
        if (source[j] === '(') depth++;
        else if (source[j] === ')' && --depth === 0) break;
      }
      out.push(...simpleCommands(source.slice(i + 2, j)));
      word += '$(…)';
      inWord = true;
      i = j;
    } else if (ch === '`') {
      const close = source.indexOf('`', i + 1);
      const end = close === -1 ? source.length : close;
      out.push(...simpleCommands(source.slice(i + 1, end)));
      word += '`…`';
      inWord = true;
      i = end;
    } else if (ch === ';' || ch === '\n' || ch === '|' || ch === '(' || ch === ')') {
      endCommand();
    } else if (ch === '&') {
      if (source[i - 1] === '>' || source[i + 1] === '>') {
        word += ch;
        inWord = true;
      } else endCommand();
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else {
      word += ch;
      inWord = true;
    }
  }
  endCommand();
  return out;
}

const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', '!', '{', '}']);
const WRAPPERS = new Set(['command', 'exec', 'nohup', 'time', 'sudo', 'doas', 'xargs', 'nice', 'timeout', 'stdbuf']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

const base = (w: string) => w.slice(w.lastIndexOf('/') + 1);

/** The words of the program actually run: keywords, env assignments and wrapper commands removed. */
export function effectiveWords(words: string[]): string[] {
  let i = 0;
  for (;;) {
    while (i < words.length && SHELL_KEYWORDS.has(words[i])) i++;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
    if (i >= words.length) return [];
    const w = base(words[i]);
    if (w === 'env') {
      i++;
      while (i < words.length && (words[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i++;
      continue;
    }
    if (WRAPPERS.has(w)) {
      i++;
      // Skip the wrapper's own options (and `timeout`'s duration).
      while (i < words.length && words[i].startsWith('-')) i++;
      if (w === 'timeout' && i < words.length && /^\d/.test(words[i])) i++;
      continue;
    }
    return words.slice(i);
  }
}

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

/** Glob → RegExp: `**` any characters, `*` any run without `/`. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
    } else if (ch === '*') re += '[^/]*';
    else re += ch.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function isProtectedBranch(branch: string, patterns: readonly string[]): boolean {
  const b = branch.replace(/^refs\/heads\//, '');
  return patterns.some((p) => globToRegExp(p).test(b));
}

const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

export interface GitContext {
  /** The branch `git` in `cwd` has checked out, or null (detached / unknown). */
  currentBranch: (cwd: string) => string | null;
}

function analyseGitPush(words: string[], cwd: string, cfg: GateConfig, git: GitContext): GateVerdict {
  // words[0] is git. Global options first.
  let i = 1;
  let dir = cwd;
  while (i < words.length && words[i].startsWith('-')) {
    const w = words[i];
    if (GIT_GLOBAL_WITH_VALUE.has(w)) {
      if (w === '-C' && words[i + 1]) dir = words[i + 1].startsWith('/') ? words[i + 1] : `${dir}/${words[i + 1]}`;
      i += 2;
    } else i++;
  }
  if (words[i] !== 'push') return { ask: false };
  const positional: string[] = [];
  const optsWithValue = new Set(['--repo', '--receive-pack', '--exec', '-o', '--push-option', '--signed', '--recurse-submodules']);
  for (let j = i + 1; j < words.length; j++) {
    const w = words[j];
    if (w === '--') {
      positional.push(...words.slice(j + 1));
      break;
    }
    if (w.startsWith('-')) {
      if (/^(-f|--force|--force-with-lease(=.*)?|--force-if-includes)$/.test(w) || (/^-[a-zA-Z]+$/.test(w) && w.includes('f'))) {
        return { ask: true, reason: 'force push' };
      }
      if (/^(--mirror|--all|--branches|--delete|-d|--prune)$/.test(w)) return { ask: true, reason: `git push ${w}` };
      if (optsWithValue.has(w)) j++;
      continue;
    }
    positional.push(w);
  }
  const refspecs = positional.slice(1);
  if (refspecs.length === 0) {
    const branch = git.currentBranch(dir);
    if (branch === null) return { ask: true, reason: 'git push from a detached or unknown branch' };
    return isProtectedBranch(branch, cfg.protectedBranches)
      ? { ask: true, reason: `push to protected branch ${branch}` }
      : { ask: false };
  }
  for (const spec of refspecs) {
    if (spec.startsWith('+')) return { ask: true, reason: `force push (${spec})` };
    const colon = spec.indexOf(':');
    const src = colon >= 0 ? spec.slice(0, colon) : spec;
    let dst = colon >= 0 ? spec.slice(colon + 1) : spec;
    if (colon >= 0 && src === '') return { ask: true, reason: `delete remote ref ${dst}` };
    if (dst === 'HEAD' || dst === '@') dst = git.currentBranch(dir) ?? '';
    if (!dst) return { ask: true, reason: `git push ${spec}` };
    if (dst.startsWith('refs/') && !dst.startsWith('refs/heads/')) continue; // tags, notes: not branches
    if (isProtectedBranch(dst, cfg.protectedBranches)) return { ask: true, reason: `push to protected branch ${dst.replace(/^refs\/heads\//, '')}` };
  }
  return { ask: false };
}

function startsWithWords(words: string[], prefix: string[]): boolean {
  if (!prefix.length || words.length < prefix.length) return false;
  return prefix.every((p, k) => (k === 0 ? base(words[k]) === base(p) : words[k] === p));
}

/** Whether a Bash command must wait for a person, and why. */
export function analyseCommand(command: string, cwd: string, cfg: GateConfig, git: GitContext, depth = 0): GateVerdict {
  if (depth > 4) return { ask: true, reason: 'deeply nested shell command' };
  const deployPrefixes = cfg.deployCommands
    .map((c) => simpleCommands(c).map(effectiveWords).find((w) => w.length > 0) ?? [])
    .filter((w) => w.length > 0);
  for (const raw of simpleCommands(command)) {
    const words = effectiveWords(raw);
    if (!words.length) continue;
    const prog = base(words[0]);
    // A shell running a script string: analyse the script.
    if (SHELLS.has(prog)) {
      const c = words.findIndex((w, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
      if (c > 0 && words[c + 1] !== undefined) {
        const v = analyseCommand(words[c + 1], cwd, cfg, git, depth + 1);
        if (v.ask) return v;
      }
      continue;
    }
    if (prog === 'eval') {
      const v = analyseCommand(words.slice(1).join(' '), cwd, cfg, git, depth + 1);
      if (v.ask) return v;
      continue;
    }
    if (prog === 'git') {
      const v = analyseGitPush(words, cwd, cfg, git);
      if (v.ask) return v;
    }
    const deploy = deployPrefixes.find((p) => startsWithWords(words, p));
    if (deploy) return { ask: true, reason: `deploy command: ${deploy.join(' ')}` };
  }
  return { ask: false };
}

export const realGit: GitContext = {
  currentBranch: (cwd) => {
    try {
      const r = spawnSync('git', ['-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8', timeout: 5000 });
      const branch = r.status === 0 ? r.stdout.trim() : '';
      return branch || null;
    } catch {
      return null;
    }
  },
};

export function decodeConfig(arg: string | undefined): GateConfig {
  const parsed = JSON.parse(Buffer.from(arg ?? '', 'base64url').toString('utf8')) as Partial<GateConfig>;
  return {
    protectedBranches: Array.isArray(parsed.protectedBranches) ? parsed.protectedBranches.filter((b) => typeof b === 'string') : [],
    deployCommands: Array.isArray(parsed.deployCommands) ? parsed.deployCommands.filter((c) => typeof c === 'string' && c.trim()) : [],
  };
}

/** The hook's stdout for a verdict (empty when it has no opinion). */
export function hookOutput(v: GateVerdict): string {
  if (!v.ask) return '';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `RunHQ approval required: ${v.reason}`,
    },
  });
}

async function main(): Promise<void> {
  let cfg: GateConfig;
  try {
    cfg = decodeConfig(process.argv[2]);
  } catch {
    // A broken configuration must not silently disable the gate: ask for everything Bash.
    cfg = { protectedBranches: ['**'], deployCommands: [] };
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  let input: { tool_name?: string; tool_input?: { command?: unknown }; cwd?: string };
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return;
  }
  if (input.tool_name !== 'Bash' || typeof input.tool_input?.command !== 'string') return;
  const verdict = analyseCommand(input.tool_input.command, input.cwd || process.cwd(), cfg, realGit);
  const out = hookOutput(verdict);
  if (out) process.stdout.write(out);
}

// Run only as the hook process, not when imported by tests.
if (process.argv[1] && /claudeGateHook\.m[tj]s$/.test(process.argv[1])) {
  main().catch(() => process.exit(0));
}
