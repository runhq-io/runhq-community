import { jobClaudeSessionId } from './jobSession.js';
import { JOB_NOTE_CLAUDE_FLAG } from '../coder/jobNote.js';
import type { ClaudeEffortLevel, ClaudePermissionMode } from './sessionSettings.js';

/**
 * The path-independent meaning of "launch Claude for this job". PTY and
 * stream-json callers add only their transport-specific flags around this.
 */
export interface JobClaudeLaunchSpec {
  claudeSessionId: string;
  name: string;
  permissionMode: ClaudePermissionMode;
  prompt: string;
  cwd: string;
  model?: string;
  effort?: ClaudeEffortLevel;
}

export interface DeriveJobClaudeLaunchSpecArgs {
  taskId: string;
  prompt: string;
  cwd: string;
  model?: string;
  effort?: ClaudeEffortLevel;
}

const JOB_PERMISSION_MODE: ClaudePermissionMode = 'bypassPermissions';

function makeSpec(
  args: DeriveJobClaudeLaunchSpecArgs,
  claudeSessionId: string,
): JobClaudeLaunchSpec {
  return {
    claudeSessionId,
    name: `task:${args.taskId}`,
    permissionMode: JOB_PERMISSION_MODE,
    prompt: args.prompt,
    cwd: args.cwd,
    ...(args.model ? { model: args.model } : {}),
    ...(args.effort ? { effort: args.effort } : {}),
  };
}

/** Derive the launch contract from the job's task identity and resolved inputs. */
export function deriveJobClaudeLaunchSpec(
  args: DeriveJobClaudeLaunchSpecArgs,
): JobClaudeLaunchSpec {
  return makeSpec(args, jobClaudeSessionId(args.taskId));
}

/**
 * The same contract expressed with workflow placeholders. Templates use this
 * only while generating their stored shell source; the engine resolves it to
 * the same values as deriveJobClaudeLaunchSpec at job runtime.
 */
export function jobClaudeLaunchTemplateSpec(
  args: Omit<DeriveJobClaudeLaunchSpecArgs, 'taskId'>,
): JobClaudeLaunchSpec {
  return makeSpec(
    { ...args, taskId: '{{$job.taskId}}' },
    '{{$job.claudeSessionId}}',
  );
}

export interface ClaudeTerminalInvocationOptions {
  attach: 'new' | 'resume';
  includePrompt: boolean;
}

/** POSIX-safe value token for the PTY shell source. */
function shellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Render only the interactive Claude invocation. Marker files, liveness guards,
 * and cwd changes intentionally remain owned by their PTY callers.
 */
export function renderClaudeTerminalInvocation(
  spec: JobClaudeLaunchSpec,
  options: ClaudeTerminalInvocationOptions,
): string {
  const attach = options.attach === 'resume' ? '--resume' : '--session-id';
  const parts = ['claude', attach, shellArg(spec.claudeSessionId)];
  if (options.includePrompt && spec.prompt) parts.push(shellArg(spec.prompt));
  parts.push('--name', shellArg(spec.name));
  if (spec.permissionMode === 'bypassPermissions') {
    parts.push('--dangerously-skip-permissions');
  } else {
    parts.push('--permission-mode', shellArg(spec.permissionMode));
  }
  // The job owner's browser, when the job's shell has a note of it (services/coder/jobNote.ts): expanded by the
  // job's own shell, so it is the job's and nobody else's.
  parts.push(JOB_NOTE_CLAUDE_FLAG);
  if (spec.model) parts.push('--model', shellArg(spec.model));
  if (spec.effort) parts.push('--effort', shellArg(spec.effort));
  return parts.join(' ');
}


/**
 * Where a `${…}` starting at `start` ends (just past its `}`): braces nest, and quotes inside it are skipped whole.
 * Unterminated: the end of the source.
 */
function parameterExpansionEnd(source: string, start: number): number {
  let depth = 0;
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      i++;
    } else if (ch === "'" || ch === '"') {
      const close = source.indexOf(ch, i + 1);
      if (close === -1) return source.length;
      i = close;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return source.length;
}

/** A word that is a parameter expansion (`${…}`): what the shell computes there, never an authored argument. */
export const isExpansionWord = (word: string): boolean => word.startsWith('${');

/** A shell redirection word (`2>&1`, `>file`, `<in`) — syntax, never an argument. */
const REDIRECTION = /^\d*[<>]/;

/**
 * The inverse of {@link renderClaudeTerminalInvocation} for a Terminal node's
 * command: the prompt template of the `claude --session-id … <prompt>` kickoff
 * inside it, or null when the command starts no fresh session with a prompt.
 *
 * A node's command IS its authored prompt — the task details plus whatever
 * finish-up policy the author kept in the same argument (see
 * templates.ts: that policy is template content, not engine behaviour). A
 * chat launch of the node has to run the coder on that text, so it reads it
 * from here rather than from a separate field the graph may predate.
 *
 * Shell words are split the way the PTY's shell would: quotes removed,
 * adjacent quoted and bare pieces joined into one word (the older template
 * spelling is `{{$job.allTaskDetails}}'…policy…'`), `'\''` unescaped.
 * Placeholders are left as written for the caller to resolve.
 */
export function promptFromClaudeKickoff(command: string): string | null {
  for (const words of shellCommands(command)) {
    if (words[0] !== 'claude') continue;
    // The renderer's contract: `claude --session-id <id> <prompt> …`. Only
    // that position is the prompt — any other word is some flag's value.
    const at = words.indexOf('--session-id');
    if (at === -1) continue;
    const candidate = words[at + 2];
    if (!candidate || candidate.startsWith('--') || REDIRECTION.test(candidate) || isExpansionWord(candidate)) continue;
    return candidate;
  }
  return null;
}

/**
 * Split shell source into its simple commands, each a list of words with the
 * quoting resolved. Enough of POSIX for kickoff commands: single and double
 * quotes, backslashes, and the `;` `&&` `||` `|` and newline separators. A
 * `${…}` parameter expansion (the job owner's browser note:
 * services/coder/jobNote.ts) is kept as written, as part of its word, with
 * the spaces and quotes inside it — the shell expands it, it is never a prompt.
 * Shell keywords (`if`, `then`, `else`, `fi`, `do`, `done`) begin a command of
 * their own, so `else touch "$M"; claude …` yields `claude …` on its own.
 */
export function shellCommands(source: string): string[][] {
  const commands: string[][] = [];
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
    if (words.length > 0) commands.push(words);
    words = [];
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '$' && source[i + 1] === '{') {
      const end = parameterExpansionEnd(source, i);
      word += source.slice(i, end);
      inWord = true;
      i = end;
    } else if (ch === "'") {
      const close = source.indexOf("'", i + 1);
      word += source.slice(i + 1, close === -1 ? source.length : close);
      inWord = true;
      i = close === -1 ? source.length : close + 1;
    } else if (ch === '"') {
      i += 1;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < source.length && '"\\$`'.includes(source[i + 1])) i += 1;
        word += source[i];
        i += 1;
      }
      inWord = true;
      i += 1;
    } else if (ch === '\\' && i + 1 < source.length) {
      word += source[i + 1];
      inWord = true;
      i += 2;
    } else if (ch === ';' || ch === '\n' || ch === '|') {
      endCommand();
      i += 1;
    } else if (ch === '&') {
      // `2>&1` keeps its `&`; `&&` and a trailing `&` end the command.
      if (source[i - 1] === '>' || source[i - 1] === '<') {
        word += ch;
        i += 1;
      } else {
        endCommand();
        i += 1;
      }
    } else if (ch === ' ' || ch === '\t') {
      endWord();
      i += 1;
    } else {
      word += ch;
      inWord = true;
      i += 1;
    }
  }
  endCommand();
  const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done']);
  return commands.flatMap((cmd) => {
    // `elif [ -f "$M" ]` and `else touch "$M"` are keyword + command.
    const out: string[][] = [];
    let current: string[] = [];
    for (const w of cmd) {
      if (KEYWORDS.has(w)) {
        if (current.length > 0) out.push(current);
        current = [];
      } else {
        current.push(w);
      }
    }
    if (current.length > 0) out.push(current);
    return out;
  });
}
