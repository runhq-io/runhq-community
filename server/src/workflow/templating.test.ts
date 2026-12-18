import { describe, it, expect } from 'vitest';
import { resolveValue, resolveString, buildArgv, extractReferences, quoteContextAt, resolveShellCommandWithEnvSecrets, UnresolvedReferenceError } from './templating.js';

describe('resolveValue', () => {
  it('returns the literal when no placeholder', () => {
    expect(resolveValue('hello', {})).toBe('hello');
  });
  it('substitutes {{nodeId}} with stringified ctx value', () => {
    expect(resolveValue('{{n1}}', { n1: 'world' })).toBe('world');
  });
  it('substitutes nested path {{nodeId.field}}', () => {
    expect(resolveValue('{{n1.greeting}}', { n1: { greeting: 'hi' } })).toBe('hi');
  });
  it('substitutes within larger string', () => {
    expect(resolveValue('Hello {{n1}}!', { n1: 'world' })).toBe('Hello world!');
  });
  it('preserves non-string types when entire value is a placeholder', () => {
    const r = resolveValue('{{n1}}', { n1: { complex: true } });
    expect(r).toEqual({ complex: true });
  });
  it('throws UnresolvedReferenceError when full-placeholder path is missing', () => {
    expect(() => resolveValue('{{missing.path}}', {})).toThrow(UnresolvedReferenceError);
    expect(() => resolveValue('{{missing.path}}', {})).toThrow(/unresolved reference \{\{missing\.path\}\}/);
  });
  it('treats present-but-undefined value as resolved (not unresolved)', () => {
    // Distinct from "key absent": `n1.optional` is explicitly set to undefined,
    // which is a legitimate value and should not raise.
    expect(resolveValue('{{n1.optional}}', { n1: { optional: undefined } })).toBeUndefined();
  });
  it('basicAuth helper base64-encodes user:password from two raw secrets', () => {
    const ctx = { secret: { WP_USER: 'alice', WP_PASS: 's3cret' } };
    // base64("alice:s3cret") === "YWxpY2U6czNjcmV0"
    expect(resolveValue('{{basicAuth.WP_USER.WP_PASS}}', ctx)).toBe('YWxpY2U6czNjcmV0');
    expect(resolveString('Basic {{basicAuth.WP_USER.WP_PASS}}', ctx)).toBe('Basic YWxpY2U6czNjcmV0');
  });
  it('basicAuth throws when a referenced secret is missing', () => {
    expect(() => resolveValue('{{basicAuth.WP_USER.WP_PASS}}', { secret: { WP_USER: 'a' } }))
      .toThrow(UnresolvedReferenceError);
  });
  it('reads $trigger shortcut', () => {
    expect(resolveValue('{{$trigger.body}}', { $trigger: { body: 'x' } })).toBe('x');
  });
  it('returns non-string templates as-is', () => {
    expect(resolveValue(42 as unknown, {})).toBe(42);
    expect(resolveValue(null as unknown, {})).toBe(null);
    expect(resolveValue({ a: 1 } as unknown, {})).toEqual({ a: 1 });
  });
  it('throws UnresolvedReferenceError when interpolated mid-string path is missing', () => {
    expect(() => resolveValue('hi {{missing}}!', {})).toThrow(UnresolvedReferenceError);
  });
  it('renders explicitly-null value as empty string mid-string (resolved, just nullish)', () => {
    expect(resolveValue('hi {{n1}}!', { n1: null })).toBe('hi !');
  });
  it('JSON-stringifies non-string values when interpolated mid-string', () => {
    expect(resolveValue('payload: {{n1}}', { n1: { ok: true } })).toBe('payload: {"ok":true}');
  });
});

describe('buildArgv (terminal node — no shell)', () => {
  it('expands {{...}} into argv positions without shell metacharacter risk', () => {
    const argv = buildArgv(['cat', '{{n1.path}}'], { n1: { path: '/tmp/$(rm -rf /)' } });
    expect(argv).toEqual(['cat', '/tmp/$(rm -rf /)']);
    // Shell metacharacters are passed verbatim because we never invoke a shell.
  });
  it('rejects non-string template results in argv (cannot exec)', () => {
    expect(() => buildArgv(['cat', '{{n1}}'], { n1: { obj: true } })).toThrow(/argv expansion/);
  });
  it('handles literal argv elements without placeholders', () => {
    expect(buildArgv(['echo', 'hello'], {})).toEqual(['echo', 'hello']);
  });
});

describe('resolveString (HTTP URL/header/body slot)', () => {
  it('only allows string-typed substitutions', () => {
    expect(() => resolveString('{{n1}}', { n1: { obj: true } })).toThrow(/string/);
  });
  it('returns the resolved string', () => {
    expect(resolveString('Bearer {{auth.token}}', { auth: { token: 'abc' } })).toBe('Bearer abc');
  });
  it('handles strings with no placeholders', () => {
    expect(resolveString('static', {})).toBe('static');
  });
  it('throws when result would be non-string for full-placeholder', () => {
    expect(() => resolveString('{{n1}}', { n1: 42 })).toThrow(/string/);
  });
});

describe('extractReferences', () => {
  it('returns [] for non-string templates', () => {
    expect(extractReferences(42)).toEqual([]);
    expect(extractReferences(null)).toEqual([]);
    expect(extractReferences({ a: 1 })).toEqual([]);
  });
  it('returns [] when there are no placeholders', () => {
    expect(extractReferences('static text')).toEqual([]);
  });
  it('returns each placeholder path in order', () => {
    expect(extractReferences('hi {{n1.foo}} and {{n2}}')).toEqual(['n1.foo', 'n2']);
  });
  it('returns the same path multiple times when it appears multiple times', () => {
    expect(extractReferences('{{a}} {{a}}')).toEqual(['a', 'a']);
  });
  it('is reentrant — repeated calls do not lose matches due to regex state', () => {
    expect(extractReferences('{{a}} {{b}}')).toEqual(['a', 'b']);
    expect(extractReferences('{{a}} {{b}}')).toEqual(['a', 'b']);
  });
});

describe('templating: credential references ({{credential.<alias>.<field>}})', () => {
  it('resolves {{credential.X.token}} against ctx', () => {
    const ctx = { credential: { GH: { token: 'ghp_x12345' } } };
    expect(resolveString('Bearer {{credential.GH.token}}', ctx)).toBe('Bearer ghp_x12345');
  });

  it('full-value placeholder returns raw string value', () => {
    const ctx = { credential: { GH: { token: 'ghp_x12345' } } };
    expect(resolveValue('{{credential.GH.token}}', ctx)).toBe('ghp_x12345');
  });

  it('throws UnresolvedReferenceError when alias missing from credential set', () => {
    expect(() => resolveString('{{credential.UNKNOWN.token}}', { credential: {} }))
      .toThrow(UnresolvedReferenceError);
  });

  it('throws UnresolvedReferenceError when field missing on attached credential', () => {
    expect(() => resolveString('{{credential.GH.missing}}', { credential: { GH: { token: 't' } } }))
      .toThrow(UnresolvedReferenceError);
  });

  it('resolves multi-credential context', () => {
    const ctx = { credential: { GH: { token: 'g' }, STRIPE: { value: 's', headerName: 'X-K' } } };
    expect(resolveString('A={{credential.GH.token}} B={{credential.STRIPE.value}}', ctx))
      .toBe('A=g B=s');
  });

  it('resolves credential field in full-value position preserving string type', () => {
    const ctx = { credential: { STRIPE: { value: 'sk_test_abc' } } };
    expect(resolveValue('{{credential.STRIPE.value}}', ctx)).toBe('sk_test_abc');
  });

  it('extractReferences identifies credential paths', () => {
    expect(extractReferences('Bearer {{credential.GH.token}}')).toEqual(['credential.GH.token']);
    expect(extractReferences('{{credential.GH.token}} and {{credential.STRIPE.value}}')).toEqual([
      'credential.GH.token',
      'credential.STRIPE.value',
    ]);
  });

  it('throws when credential namespace is entirely absent from ctx', () => {
    expect(() => resolveString('{{credential.GH.token}}', {}))
      .toThrow(UnresolvedReferenceError);
  });
});

describe('quoteContextAt', () => {
  const at = (src: string) => quoteContextAt(src, src.indexOf('@'));

  it('reports bare context outside any quotes', () => {
    expect(at('curl --data @')).toBe('bare');
  });
  it('reports single context inside single quotes', () => {
    expect(at("curl -H 'Bearer @'")).toBe('single');
  });
  it('reports double context inside double quotes', () => {
    expect(at('curl -H "Bearer @"')).toBe('double');
  });
  it('returns to bare after a quoted run closes', () => {
    expect(at("echo 'closed' @")).toBe('bare');
    expect(at('echo "closed" @')).toBe('bare');
  });
  it('treats a quote inside the other quote style as a literal', () => {
    expect(at(`echo "it's @"`)).toBe('double');
    expect(at(`echo 'say "hi" @'`)).toBe('single');
  });
  it('honors backslash escapes in bare and double context', () => {
    expect(at('echo \\" @')).toBe('bare');
    expect(at('echo "a \\" @"')).toBe('double');
  });
  it('does NOT treat a backslash as an escape inside single quotes', () => {
    // POSIX: single quotes have no escapes — the run ends at the next '.
    expect(at("echo 'a\\' @")).toBe('bare');
  });
});

describe('resolveShellCommandWithEnvSecrets', () => {
  const names = new Set(['TOKEN']);
  const ctx = { secret: { TOKEN: 's3cr3t' }, n1: 'val' };

  it('never emits the secret value, only a ${NAME} expansion', () => {
    const out = resolveShellCommandWithEnvSecrets('deploy --key {{secret.TOKEN}}', ctx, names);
    expect(out).toBe('deploy --key "${TOKEN}"');
    expect(out).not.toContain('s3cr3t');
  });

  it('braces the expansion so an adjacent word cannot glue onto the name', () => {
    const out = resolveShellCommandWithEnvSecrets('x {{secret.TOKEN}}SUFFIX', ctx, names);
    expect(out).toBe('x "${TOKEN}"SUFFIX'); // NOT $TOKENSUFFIX
  });

  it('adapts the spelling to the quoting context', () => {
    expect(resolveShellCommandWithEnvSecrets('a "b {{secret.TOKEN}}"', ctx, names))
      .toBe('a "b ${TOKEN}"');
    expect(resolveShellCommandWithEnvSecrets("a 'b {{secret.TOKEN}}'", ctx, names))
      .toBe(`a 'b '"\${TOKEN}"''`);
  });

  it('still substitutes non-secret references by value', () => {
    expect(resolveShellCommandWithEnvSecrets('echo {{n1}} {{secret.TOKEN}}', ctx, names))
      .toBe('echo val "${TOKEN}"');
  });

  it('throws on a secret outside the injected scope rather than expanding an empty var', () => {
    // An out-of-scope secret is NOT in the shell's env, so a ${NAME} expansion
    // would silently become '' — fail loudly instead.
    expect(() => resolveShellCommandWithEnvSecrets('x {{secret.OTHER}}', ctx, names))
      .toThrow(UnresolvedReferenceError);
  });
});

describe('resolveShellCommandWithEnvSecrets — credentials never appear literally', () => {
  const names = new Set(['U', 'P', 'T']);
  const ctx = { secret: { U: 'admin', P: 'hunter2', T: 's3cr3t' } };
  const r = (t: string) => resolveShellCommandWithEnvSecrets(t, ctx, names);

  it('compiles {{basicAuth.U.P}} to a shell-side base64, not the encoded credential', () => {
    // The old inline form substituted base64("admin:hunter2") = YWRtaW46aHVudGVyMg==
    // straight into the command line, which the pty then echoed. Worse, the
    // Redactor registers the RAW values, so the derived form was not even
    // scrubbed from workflow events.
    const out = r('curl -H "Authorization: Basic {{basicAuth.U.P}}"');
    expect(out).not.toContain('YWRtaW46aHVudGVyMg==');
    expect(out).not.toContain('admin');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('$(printf \'%s:%s\' "${U}" "${P}" | base64 | tr -d \'\\n\')');
  });

  it('throws on a basicAuth pair outside the node\'s declared scope', () => {
    expect(() => resolveShellCommandWithEnvSecrets('x {{basicAuth.U.OTHER}}', ctx, names))
      .toThrow(UnresolvedReferenceError);
  });

  it('emits a BARE expansion inside a heredoc — quotes are literal text there', () => {
    // `KEY="${T}"` inside a heredoc writes the quote characters into the file.
    expect(r('cat <<EOF\nKEY={{secret.T}}\nEOF')).toBe('cat <<EOF\nKEY=${T}\nEOF');
  });

  it('resumes normal context after the heredoc terminator', () => {
    expect(r('cat <<EOF\nbody\nEOF\necho {{secret.T}}'))
      .toBe('cat <<EOF\nbody\nEOF\necho "${T}"');
  });

  it('refuses a quoted heredoc, where nothing would expand', () => {
    // <<'EOF' performs NO expansion — emitting ${T} would write the literal
    // text "${T}" into the document. Fail loudly instead of writing garbage.
    expect(() => r("cat <<'EOF'\nKEY={{secret.T}}\nEOF")).toThrow(/quoted heredoc/);
  });

  it('sees the quoting INSIDE a command substitution, not the enclosing string', () => {
    // The placeholder is single-quoted within $(...), even though the whole
    // substitution sits inside double quotes. A bare ${T} would not expand.
    const out = r(`echo "$(printf '%s' '{{secret.T}}')"`);
    expect(out).toBe(`echo "$(printf '%s' ''"\${T}"'')"`);
    expect(out).not.toContain('s3cr3t');
  });
});

describe('quoteContextAt — substitution and heredoc-delimiter edge cases', () => {
  const names = new Set(['T']);
  const ctx = { secret: { T: 's3cr3t' } };
  const r = (t: string) => resolveShellCommandWithEnvSecrets(t, ctx, names);

  it('sees single quotes inside a BACKTICK substitution, like $(...)', () => {
    // A backtick run is its own context: the inner '' suppress expansion even
    // though the whole run sits in double quotes. A bare ${T} would stay literal.
    const out = r('echo "`printf \'%s\' \'{{secret.T}}\'`"');
    expect(out).toBe('echo "`printf \'%s\' \'\'"${T}"\'\'`"');
    expect(out).not.toContain('s3cr3t');
  });

  it('handles a bare backtick substitution', () => {
    expect(r('echo `printf %s {{secret.T}}`')).toBe('echo `printf %s "${T}"`');
  });

  it('treats a delimiter quoted ANYWHERE as literal (<<E\'OF\')', () => {
    // The shell reads <<E'OF' as the literal delimiter EOF — no expansion. The
    // scanner used to see delim "E", never find it, and emit an expansion that
    // would be written out as literal text.
    expect(() => r("cat <<E'OF'\nKEY={{secret.T}}\nEOF")).toThrow(/quoted heredoc/);
  });

  it('treats a backslash-escaped delimiter as literal (<<\\EOF)', () => {
    expect(() => r('cat <<\\EOF\nKEY={{secret.T}}\nEOF')).toThrow(/quoted heredoc/);
  });
});
