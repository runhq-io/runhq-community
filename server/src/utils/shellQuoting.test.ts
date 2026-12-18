import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { embedShellValue, quoteContextAt, shellEscape, shellExpansionFor, shellQuote } from './shellQuoting.js';

describe('shellEscape', () => {
  it('leaves safe identifiers alone', () => {
    expect(shellEscape('hello')).toBe('hello');
    expect(shellEscape('task:abc-123')).toBe('task:abc-123');
  });
  it('single-quotes anything else', () => {
    expect(shellEscape('hello world')).toBe("'hello world'");
    expect(shellEscape("it's")).toBe("'it'\\''s'");
    expect(shellEscape('')).toBe("''");
  });
});

describe('embedShellValue', () => {
  it('bare context self-quotes (the classic escape)', () => {
    expect(embedShellValue('a b', 'bare')).toBe("'a b'");
    expect(embedShellValue('', 'bare')).toBe("''");
  });

  it('single context adds NO quotes of its own', () => {
    // The author already wrote the quotes; adding ours collapses them into an
    // empty string and closes the run — the production prompt-loss bug.
    expect(embedShellValue('a b', 'single')).toBe('a b');
    expect(embedShellValue('', 'single')).toBe('');
    expect(embedShellValue("it's", 'single')).toBe("it'\\''s");
  });

  it('double context escapes only what the shell still reads there', () => {
    expect(embedShellValue('a b', 'double')).toBe('a b');
    expect(embedShellValue('say "hi"', 'double')).toBe('say \\"hi\\"');
    expect(embedShellValue('$HOME `id` \\ ', 'double')).toBe('\\$HOME \\`id\\` \\\\ ');
    // Single quotes are ordinary characters inside double quotes.
    expect(embedShellValue("it's", 'double')).toBe("it's");
  });

  it('heredoc context escapes expansions but not quotes', () => {
    expect(embedShellValue('$HOME `id` \\', 'heredoc')).toBe('\\$HOME \\`id\\` \\\\');
    expect(embedShellValue('"a" \'b\'', 'heredoc')).toBe('"a" \'b\'');
  });

  it('heredoc-literal context is verbatim — nothing expands there', () => {
    const v = '$HOME `id` \\ "a" \'b\'';
    expect(embedShellValue(v, 'heredoc-literal')).toBe(v);
  });

  /**
   * The contract that actually matters: for every context, a value embedded at
   * a placeholder must come back out of a real shell byte-for-byte.
   */
  describe('round-trips through real bash', () => {
    const values = [
      'plain',
      'with spaces',
      "single ' quote",
      'double " quote',
      'dollar $HOME and `backtick`',
      'back\\slash',
      'multi\nline\nvalue',
      '# leading hash',
      'semi; colon && pipe | glob *',
      '',
    ];

    const cases: Array<{ name: string; template: string }> = [
      { name: 'bare', template: 'printf %s __V__' },
      { name: 'single', template: "printf %s '__V__'" },
      { name: 'double', template: 'printf %s "__V__"' },
    ];

    for (const { name, template } of cases) {
      for (const value of values) {
        it(`${name}: ${JSON.stringify(value)}`, () => {
          const at = template.indexOf('__V__');
          const context = quoteContextAt(template, at);
          expect(context).toBe(name);
          const source = template.replace('__V__', embedShellValue(value, context));
          const out = execFileSync('bash', ['-c', source], { encoding: 'utf8' });
          expect(out).toBe(value);
        });
      }
    }

    for (const value of values.filter(v => !v.includes('\n'))) {
      it(`heredoc: ${JSON.stringify(value)}`, () => {
        const template = 'cat <<EOF\n__V__\nEOF';
        const at = template.indexOf('__V__');
        expect(quoteContextAt(template, at)).toBe('heredoc');
        const source = template.replace('__V__', embedShellValue(value, 'heredoc'));
        const out = execFileSync('bash', ['-c', source], { encoding: 'utf8' });
        expect(out).toBe(value + '\n');
      });

      it(`heredoc-literal: ${JSON.stringify(value)}`, () => {
        const template = "cat <<'EOF'\n__V__\nEOF";
        const at = template.indexOf('__V__');
        expect(quoteContextAt(template, at)).toBe('heredoc-literal');
        const source = template.replace('__V__', embedShellValue(value, 'heredoc-literal'));
        const out = execFileSync('bash', ['-c', source], { encoding: 'utf8' });
        expect(out).toBe(value + '\n');
      });
    }
  });

  /**
   * Non-execution has to be proven by a SIDE EFFECT, not by inspecting stdout:
   * the payload necessarily contains the injected command as text, so asserting
   * the output doesn't mention it can never hold. The marker file is the real
   * evidence — if the shell ever ran the payload, the file exists.
   */
  it('a value cannot break out of the run it is embedded in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runhq-inject-'));
    const marker = join(dir, 'pwned');
    const hostile = `'; touch ${marker}; :'`;

    for (const context of ['bare', 'single', 'double'] as const) {
      const template =
        context === 'bare' ? 'printf %s __V__'
          : context === 'single' ? "printf %s '__V__'"
            : 'printf %s "__V__"';
      const source = template.replace('__V__', embedShellValue(hostile, context));
      const out = execFileSync('bash', ['-c', source], { encoding: 'utf8' });
      // The payload comes back as inert text, one argument, byte for byte...
      expect(out).toBe(hostile);
      // ...and `touch` never ran.
      expect(existsSync(marker)).toBe(false);
    }
  });
});

/**
 * The scanner decides whether a value gets self-quoted (`bare`) or emitted with
 * only in-context escaping. A context it reports WRONGLY is therefore a command
 * injection, not a cosmetic slip: `heredoc` and `double` both emit the value
 * without wrapping quotes, so a mis-scan lets `; rm -rf …` out of the string.
 *
 * These are regressions found by an adversarial review. Before the
 * context-aware substitution existed every value was self-quoted, so a mis-scan
 * was harmless; making substitution depend on the scanner made its accuracy
 * load-bearing.
 */
describe('quoteContextAt — mis-scans that would become injections', () => {
  const at = (src: string) => quoteContextAt(src, src.indexOf('@'));

  it('does not read `<<` inside an arithmetic command as a heredoc', () => {
    // `(( n = 1 << 2 ))` is a left shift, not a here-document.
    expect(at('(( n = 1 << 2 ))\necho @')).toBe('bare');
  });

  it('does not read `<<` inside an arithmetic expansion as a heredoc', () => {
    expect(at('n=$(( 1 << 2 )); echo @')).toBe('bare');
  });

  it('does not enter heredoc mode when the delimiter never appears', () => {
    // Nothing later terminates it, so this cannot be a real heredoc body.
    // Defaulting to `bare` keeps the value self-quoted instead of naked.
    expect(at('echo a << NEVERCLOSED\necho @')).toBe('bare');
  });

  it('still recognises a real heredoc body', () => {
    expect(at('cat <<EOF\nvalue=@\nEOF')).toBe('heredoc');
    expect(at("cat <<'EOF'\nvalue=@\nEOF")).toBe('heredoc-literal');
  });

  it('finds the true end of a backtick run containing escaped backticks', () => {
    // The placeholder is single-quoted inside the backtick body; a matcher that
    // stops at the first `\`` mis-reports it as double-quoted.
    expect(at('echo "`echo \\`printf x\\`; printf \'%s\' \'@\'`"')).toBe('single');
  });

  it('still skips a backtick run that ends before the target', () => {
    expect(at('echo `date`; echo @')).toBe('bare');
  });

  // An UNQUOTED heredoc body still performs command substitution, and inside
  // that substitution the ordinary quoting rules are back in force. Treating
  // the whole body as opaque text reports 'heredoc' — which emits the value
  // with no quotes at all — for a position that is really single-quoted.
  it('sees quoting inside a $( ) substitution in an unquoted heredoc body', () => {
    expect(at("cat <<EOF\n$(printf '%s' '@')\nEOF")).toBe('single');
  });

  it('sees quoting inside a backtick substitution in an unquoted heredoc body', () => {
    expect(at('cat <<EOF\n`printf \'%s\' \'@\'`\nEOF')).toBe('single');
  });

  it('leaves plain heredoc text as heredoc even when the body has a substitution', () => {
    expect(at('cat <<EOF\n$(date)\nvalue=@\nEOF')).toBe('heredoc');
  });

  it('a QUOTED heredoc expands nothing, so its body stays literal throughout', () => {
    expect(at("cat <<'EOF'\n$(printf '%s' '@')\nEOF")).toBe('heredoc-literal');
  });

  it('respects a backslash-escaped substitution in a heredoc body', () => {
    // `\$(` is not an expansion, so the position is ordinary document text.
    expect(at('cat <<EOF\n\\$(printf @)\nEOF')).toBe('heredoc');
  });
});

describe('shellExpansionFor', () => {
  it('still spells ${VAR} per context (unchanged behaviour)', () => {
    expect(shellExpansionFor('${T}', 'bare')).toBe('"${T}"');
    expect(shellExpansionFor('${T}', 'double')).toBe('${T}');
    expect(shellExpansionFor('${T}', 'single')).toBe('\'"${T}"\'');
    expect(shellExpansionFor('${T}', 'heredoc')).toBe('${T}');
    expect(() => shellExpansionFor('${T}', 'heredoc-literal')).toThrow(/quoted heredoc/);
  });
});

describe('shellQuote', () => {
  it('wraps a simple string in single-quotes', () => {
    expect(shellQuote('hello world')).toBe("'hello world'");
  });

  it('escapes embedded single-quotes', () => {
    expect(shellQuote("it's fine")).toBe("'it'\\''s fine'");
  });

  it('handles multiple embedded single-quotes', () => {
    expect(shellQuote("a'b'c")).toBe("'a'\\''b'\\''c'");
  });

  it('does not escape other shell metacharacters (they are safe inside single-quotes)', () => {
    const input = '$(rm -rf /) && `evil`; | > < $VAR';
    const quoted = shellQuote(input);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    // Dangerous chars present but neutralised by quoting
    expect(quoted).toContain('$(rm -rf /)');
  });
});
