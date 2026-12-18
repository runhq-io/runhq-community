// Templating substitution that's safe by construction:
//  - resolveValue: returns the resolved JS value (any type) for use in JSON bodies / generic slots
//  - resolveString: returns ONLY a string; throws if substitution would yield a non-string
//  - buildArgv: returns argv array for spawn() — no shell, no string concatenation
//
// We never assemble argv into a single shell-parsed string; we never use string-replace
// on URL/path positions without explicit type narrowing. This is the security backbone
// for the engine.
//
// Unresolved references throw `UnresolvedReferenceError`. Earlier versions silently
// substituted '' for missing paths, which let typos in `{{nodeId.field}}` silently
// produce empty strings — agents would run without context, HTTP nodes would post
// empty bodies, and authors had no signal anything was wrong. Failing fast surfaces
// the typo at runtime; the inspector's save-time validator surfaces it earlier.

import { embedShellValue, quoteContextAt, shellExpansionFor } from '../utils/shellQuoting.js';

// The shell-quoting primitives live in utils/shellQuoting.ts so the legacy
// `jobStartCommand` resolver (utils/commandTemplate.ts) shares one definition
// with the workflow engine. Re-exported here because this module is their
// historical home and callers/tests import them from it.
export { embedShellValue, quoteContextAt, shellExpansionFor, type QuoteContext } from '../utils/shellQuoting.js';

const PLACEHOLDER = /\{\{\s*([\w$][\w$.]*)\s*\}\}/g;
const FULL_PLACEHOLDER = /^\{\{\s*([\w$][\w$.]*)\s*\}\}$/;

export class UnresolvedReferenceError extends Error {
  constructor(
    public readonly path: string,
    public readonly template: string,
  ) {
    super(`templating: unresolved reference {{${path}}} in "${template}"`);
    this.name = 'UnresolvedReferenceError';
  }
}

function lookup(path: string, ctx: Record<string, unknown>): { found: boolean; value: unknown } {
  const parts = path.split('.');
  // Synthetic helper: `{{basicAuth.USER_SECRET.PASS_SECRET}}` resolves to the
  // base64 of `value(USER_SECRET):value(PASS_SECRET)`, i.e. the credential for
  // an `Authorization: "Basic …"` header — built at run time from two RAW
  // secrets so authors never pre-encode (a raw "user:password" sent as Basic
  // 401s). Reads the same `secret` namespace executors merge into ctx.
  if (parts[0] === 'basicAuth') {
    if (parts.length !== 3) return { found: false, value: undefined };
    const secrets = ctx.secret as Record<string, unknown> | undefined;
    const user = secrets?.[parts[1]!];
    const pass = secrets?.[parts[2]!];
    if (typeof user !== 'string' || typeof pass !== 'string') {
      return { found: false, value: undefined };
    }
    return { found: true, value: Buffer.from(`${user}:${pass}`).toString('base64') };
  }
  let cur: unknown = ctx;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return { found: false, value: undefined };
    if (!(p in (cur as Record<string, unknown>))) return { found: false, value: undefined };
    cur = (cur as Record<string, unknown>)[p];
  }
  return { found: true, value: cur };
}

export function resolveValue(template: unknown, ctx: Record<string, unknown>): unknown {
  if (typeof template !== 'string') return template;
  const full = template.match(FULL_PLACEHOLDER);
  if (full) {
    const path = full[1];
    const { found, value } = lookup(path, ctx);
    if (!found) throw new UnresolvedReferenceError(path, template);
    return value;
  }
  return template.replace(PLACEHOLDER, (_, path) => {
    const { found, value } = lookup(path, ctx);
    if (!found) throw new UnresolvedReferenceError(path, template);
    if (value == null) return '';
    if (typeof value === 'string') return value;
    return JSON.stringify(value);
  });
}

export function resolveString(template: string, ctx: Record<string, unknown>): string {
  const r = resolveValue(template, ctx);
  if (typeof r !== 'string') {
    throw new Error(`templating: expected string result for "${template}", got ${typeof r}`);
  }
  return r;
}

export function buildArgv(template: string[], ctx: Record<string, unknown>): string[] {
  return template.map((t, i) => {
    const r = resolveValue(t, ctx);
    if (typeof r !== 'string') {
      throw new Error(`templating: argv expansion at position ${i} produced non-string (${typeof r})`);
    }
    return r;
  });
}

/**
 * Spell a resolved value for the position it occupies in `template`.
 *
 * The value is escaped for the quoting context the placeholder actually sits
 * in, so an author who writes `'{{$job.allTaskDetails}}'` gets the same single
 * argv element as one who writes it bare. Substituting a self-quoted
 * `shellEscape(value)` unconditionally used to break the quoted spelling: the
 * author's `'` and the escaper's `'` collapsed into an empty string, the run
 * closed, and the remainder of a multi-line value was word-split as bare shell.
 */
function embedResolved(value: unknown, template: string, offset: number): string {
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  return embedShellValue(str, quoteContextAt(template, offset));
}

/**
 * Render a shell command source string: each `{{path}}` placeholder is
 * replaced with the shell-escaped value of the resolved reference, and the
 * surrounding shell syntax (flags, operators, literal punctuation) is left
 * untouched. Lets authors write
 *
 *   claude {{$job.allTaskDetails}} --name task:{{$job.taskId}}
 *
 * and get a single PTY line where the (possibly multi-word) task details are
 * safely quoted while the flag stays a real flag. Distinct from `buildArgv`,
 * which is for explicit token arrays where the whole token gets escaped.
 *
 * Quoting the placeholder yourself — `claude '{{$job.allTaskDetails}}'` or
 * `"{{…}}"` — is equally valid: the substitution adapts to the context it lands
 * in (see {@link embedShellValue}) instead of always adding its own quotes.
 *
 * Unresolved references throw {@link UnresolvedReferenceError} — same
 * fail-fast policy as `resolveValue`. Null/undefined values render as the empty
 * string for the position (`''` when bare, nothing at all when already quoted).
 */
export function resolveShellCommand(template: string, ctx: Record<string, unknown>): string {
  if (!template) return template;
  return template.replace(PLACEHOLDER, (_match, path: string, offset: number) => {
    const { found, value } = lookup(path, ctx);
    if (!found) throw new UnresolvedReferenceError(path, template);
    return embedResolved(value ?? '', template, offset);
  });
}

/**
 * Shell expression that base64-encodes `user:pass` from two env vars at run
 * time — the `{{basicAuth.U.P}}` helper without the value ever leaving the
 * server.
 *
 * `{{basicAuth.U.P}}` resolves to base64("<user>:<pass>"), a DERIVED credential.
 * Substituting it inline typed that credential into the PTY (echoed → terminal,
 * scrollback, clean log) — and because the run's Redactor only registers the RAW
 * secret values, the base64 form was not even scrubbed from workflow events.
 * Computing it in the shell from `${U}` / `${P}` (which are injected
 * out-of-band) keeps it off every one of those surfaces.
 *
 * No new env var is created, so this inherits its scoping from U and P: a node
 * that did not declare them has them `unset`, and there is no derived leftover
 * for a later node to read.
 */
export function basicAuthExpansion(userVar: string, passVar: string): string {
  return `$(printf '%s:%s' "\${${userVar}}" "\${${passVar}}" | base64 | tr -d '\\n')`;
}

/**
 * Render a shell command whose `{{secret.NAME}}` placeholders become `${NAME}`
 * shell expansions instead of the secret's literal value. Every other
 * placeholder resolves exactly as in {@link resolveShellCommand}.
 *
 * This is the terminal executor's substitution path, and it exists for one
 * reason: a pty echoes everything typed into it. A literal secret in the
 * command line comes straight back out on the session's data stream and into
 * the live terminal, the persisted scrollback, and the agent-readable clean log
 * — none of which pass through the run's Redactor. Emitting `${NAME}` keeps the
 * value server-side; the shell supplies it at exec time from the environment
 * injected out-of-band (TerminalSessionResolver.injectEnv).
 *
 * `{{basicAuth.U.P}}` is handled the same way, and MUST be: it resolves to
 * base64("user:pass"), a DERIVED credential that the Redactor never even sees
 * (it registers the raw values, not their base64). It becomes a shell
 * command-substitution that encodes `${U}`/`${P}` at exec time.
 *
 * `secretNames` is the set of secrets actually injected into that shell — the
 * node's allowlisted scope. A `{{secret.X}}` (or a basicAuth pair) outside it is
 * left to the normal lookup, which throws UnresolvedReferenceError, so an
 * unscoped reference still fails loudly instead of silently expanding to an
 * empty string.
 */
export function resolveShellCommandWithEnvSecrets(
  template: string,
  ctx: Record<string, unknown>,
  secretNames: ReadonlySet<string>,
): string {
  if (!template) return template;
  return template.replace(PLACEHOLDER, (_match, path: string, offset: number) => {
    const parts = path.split('.');

    if (parts[0] === 'secret' && parts.length === 2 && secretNames.has(parts[1]!)) {
      return shellExpansionFor(`\${${parts[1]}}`, quoteContextAt(template, offset), `{{${path}}}`);
    }

    // base64("user:pass") computed by the SHELL, never substituted as a literal.
    if (
      parts[0] === 'basicAuth' && parts.length === 3 &&
      secretNames.has(parts[1]!) && secretNames.has(parts[2]!)
    ) {
      return shellExpansionFor(
        basicAuthExpansion(parts[1]!, parts[2]!),
        quoteContextAt(template, offset),
        `{{${path}}}`,
      );
    }

    const { found, value } = lookup(path, ctx);
    if (!found) throw new UnresolvedReferenceError(path, template);
    return embedResolved(value ?? '', template, offset);
  });
}

/**
 * Extract every `{{path}}` reference from a template string. Used by the
 * inspector's save-time validator to walk a definition and warn on
 * references that no upstream node (or well-known variable) can satisfy.
 *
 * Returns an empty array when `template` is not a string or contains no
 * placeholders. The same path can appear multiple times — callers
 * de-dupe if they want unique paths.
 */
export function extractReferences(template: unknown): string[] {
  if (typeof template !== 'string') return [];
  const out: string[] = [];
  let m: RegExpExecArray | null;
  // Reset lastIndex defensively — the regex is module-scoped with /g.
  PLACEHOLDER.lastIndex = 0;
  while ((m = PLACEHOLDER.exec(template)) !== null) {
    out.push(m[1]);
  }
  return out;
}
