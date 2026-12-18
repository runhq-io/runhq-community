/**
 * POSIX shell quoting primitives shared by every path that builds a command
 * line from a template: the workflow engine's `resolveShellCommand`
 * (workflow/templating.ts) and the legacy `jobStartCommand` resolver
 * (utils/commandTemplate.ts).
 *
 * The central idea is that a substituted value must be spelled according to
 * WHERE it lands in the command source. `shellEscape` alone is only correct in
 * a bare (unquoted) position; dropping its single-quoted output into a run the
 * author already quoted produces broken shell. `quoteContextAt` answers "which
 * quoting context is this offset in", and `embedShellValue` /
 * `shellExpansionFor` spell a literal value / a `${VAR}` expansion for it.
 */

/**
 * POSIX shell-escape a single value using single quotes. Identifiers that need
 * no escaping are returned as-is.
 *
 * Correct ONLY for a bare position. Use {@link embedShellValue} when the
 * position may already be quoted.
 */
export function shellEscape(s: string): string {
  if (s === '') return "''";
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * POSIX shell-quote a value, always: wraps it in single quotes, spelling any
 * embedded single quote as `'\''`. The value is one word wherever it lands in
 * a bare position, whatever it holds. Use it for a command line built from
 * untrusted text (a ticket, a chat message) so nothing is ever interpolated
 * unquoted; {@link shellEscape} leaves plain identifiers bare.
 */
export function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * Where in a shell source string an index falls, quoting-wise.
 *
 * `heredoc` / `heredoc-literal` are the bodies of `<<EOF` / `<<'EOF'`. They are
 * separate contexts because heredoc bodies invert the normal rules: quote
 * characters are ordinary text there, so the quoting we would add elsewhere
 * would be written out literally.
 */
export type QuoteContext = 'bare' | 'single' | 'double' | 'heredoc' | 'heredoc-literal';

/**
 * Parse a heredoc delimiter word starting at `i`.
 *
 * ANY quoting anywhere in the word makes the heredoc literal (no expansion at
 * all) — `<<'EOF'`, `<<"EOF"`, `<<\EOF` and the mixed `<<E'OF'` are all the same
 * to the shell, and all mean "expand nothing". The effective delimiter is the
 * word with its quotes removed (`E'OF'` → `EOF`).
 */
function parseHeredocDelimiter(
  source: string,
  i: number,
): { delim: string; literal: boolean; end: number } | null {
  let delim = '';
  let literal = false;
  let j = i;
  let q: "'" | '"' | null = null;

  for (; j < source.length; j++) {
    const c = source[j]!;
    if (q) {
      if (c === q) { q = null; continue; }
      delim += c;
      continue;
    }
    if (c === '\\') { literal = true; if (j + 1 < source.length) delim += source[++j]; continue; }
    if (c === "'" || c === '"') { literal = true; q = c; continue; }
    if (/[\s;&|<>()]/.test(c)) break; // word ends
    delim += c;
  }

  if (!delim) return null;
  return { delim, literal, end: j };
}

/**
 * Index of the backtick closing the run opened at `open`.
 *
 * A backslash escapes the next character inside a backtick body — that is how
 * backtick substitutions nest (`` \` ``). Scanning with a plain `indexOf` stops
 * at the first ESCAPED backtick, which ends the run in the wrong place and
 * makes every subsequent quote read inside-out. Returns -1 when unterminated.
 */
function matchingBacktick(source: string, open: number): number {
  for (let i = open + 1; i < source.length; i++) {
    if (source[i] === '\\') { i++; continue; }
    if (source[i] === '`') return i;
  }
  return -1;
}

/**
 * Whether a line equal to `delim` actually appears after the line starting at
 * `announcedAt` — i.e. whether this `<<WORD` opens a REAL here-document.
 *
 * Without this check, anything that merely looks like `<<WORD` (most easily a
 * left shift the arithmetic guard didn't catch) puts the scanner into heredoc
 * mode for the whole rest of the template, and heredoc mode emits values with
 * NO surrounding quotes. An unterminated heredoc is malformed input; treating
 * it as ordinary text keeps values self-quoted, which is the safe direction.
 */
function hasHeredocTerminator(
  source: string,
  announcedAt: number,
  delim: string,
  stripTabs: boolean,
): boolean {
  let i = source.indexOf('\n', announcedAt);
  if (i === -1) return false; // no body at all
  i += 1;
  while (i <= source.length) {
    let end = source.indexOf('\n', i);
    if (end === -1) end = source.length;
    let line = source.slice(i, end).replace(/\r$/, '');
    if (stripTabs) line = line.replace(/^\t+/, '');
    if (line === delim) return true;
    if (end === source.length) return false;
    i = end + 1;
  }
  return false;
}

/**
 * Index of the `)` closing the `(` at `open`, honouring nesting and quotes.
 * Returns -1 when unbalanced.
 */
function matchingParen(source: string, open: number): number {
  let depth = 0;
  let q: "'" | '"' | null = null;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (q === "'") { if (c === "'") q = null; continue; }
    if (c === '\\') { i++; continue; }
    if (q === '"') { if (c === '"') q = null; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/**
 * Quoting context of `index` within a POSIX shell source string.
 *
 * Scans from the start applying the shell's own quoting rules:
 *   - bare:   `\` escapes the next character; `'` opens single; `"` opens double
 *   - single: nothing escapes — the region ends at the next `'`
 *   - double: `\` escapes the next character; the region ends at the next `"`
 *   - `<<WORD` / `<<-WORD` opens a heredoc whose BODY starts on the next line
 *     and ends at a line equal to WORD. Inside that body, quotes are literal
 *     text and only parameter expansion happens — unless WORD was quoted
 *     (`<<'EOF'`), in which case not even that happens.
 *
 * Used to decide how a substituted value (or a `{{secret.NAME}}` expansion)
 * must be spelled so the shell yields exactly the single intended value.
 * Exact for that purpose; it is not a full shell parser (`$(...)` nesting is
 * not modelled — but a placeholder inside a command substitution still lands
 * in a correct bare/quoted context, which is what matters).
 *
 * The scan runs over the TEMPLATE, i.e. before substitution, so quote
 * characters inside the substituted values cannot influence the result. That
 * is deliberate: the author's quoting structure decides the context, and each
 * value is then escaped so it cannot break out of it.
 */
export function quoteContextAt(source: string, index: number): QuoteContext {
  let ctx: QuoteContext = 'bare';
  // Heredocs announced on the current line, opened once the line ends.
  const pending: Array<{ delim: string; literal: boolean; stripTabs: boolean }> = [];
  let active: { delim: string; literal: boolean; stripTabs: boolean } | null = null;
  let lineStart = 0;

  for (let i = 0; i < index && i < source.length; i++) {
    const c = source[i];

    if (active) {
      // Inside a heredoc body quotes are plain text — but an UNQUOTED body
      // still performs command substitution, and inside a substitution the
      // ordinary quoting rules apply again. Treating the whole body as opaque
      // reports 'heredoc' (which emits a value with NO quotes) for a position
      // that is really quoted. A quoted body (<<'EOF') expands nothing, so it
      // genuinely is opaque and is left alone.
      if (!active.literal) {
        // `\` suppresses the expansion that follows it. Never consume a
        // newline here — the terminator scan below is line-based.
        if (c === '\\' && source[i + 1] !== '\n' && i + 1 < source.length) { i++; continue; }

        if (c === '$' && source[i + 1] === '(') {
          const close = matchingParen(source, i + 1);
          if (close > i) {
            if (index <= close) {
              const body = source.slice(i + 2, close);
              return quoteContextAt(body, index - (i + 2));
            }
            i = close;
            continue;
          }
        }

        if (c === '`') {
          const close = matchingBacktick(source, i);
          if (close > i) {
            if (index <= close) {
              const body = source.slice(i + 1, close);
              return quoteContextAt(body, index - (i + 1));
            }
            i = close;
            continue;
          }
        }
      }

      // Otherwise the only thing that matters is whether this line terminates
      // the document.
      if (c === '\n') {
        // Tolerate CRLF: a trailing \r would stop the terminator ever matching,
        // leaving everything after the heredoc misread as still inside it.
        const line = source.slice(lineStart, i).replace(/\r$/, '');
        const candidate = active.stripTabs ? line.replace(/^\t+/, '') : line;
        if (candidate === active.delim) active = null;
        lineStart = i + 1;
        if (!active && pending.length > 0) active = pending.shift()!;
      }
      continue;
    }

    if (c === '\n') {
      lineStart = i + 1;
      if (pending.length > 0) active = pending.shift()!;
      // A newline also terminates an unterminated quote region in practice;
      // leave ctx alone (malformed input stays malformed) but reset heredoc scan.
      continue;
    }

    if (ctx === 'single') {
      if (c === "'") ctx = 'bare';
      continue;
    }
    if (c === '\\') { i++; continue; } // escapes the next char in bare + double

    // `$(` starts a command substitution, which is parsed as a FRESH shell
    // context: quoting does not carry into it, and quoting inside it does not
    // leak out. Without this, `"$(cmd '{{secret.T}}')"` reads as double-quoted
    // (emitting a bare `${T}`) when the placeholder is really inside single
    // quotes, where nothing expands — a literal `${T}` in the output.
    if (c === '$' && source[i + 1] === '(') {
      const close = matchingParen(source, i + 1);
      if (close > i) {
        if (index <= close) {
          // The target is INSIDE this substitution — recurse into its body.
          const body = source.slice(i + 2, close);
          return quoteContextAt(body, index - (i + 2));
        }
        i = close; // Skip the whole substitution; its quoting is self-contained.
        continue;
      }
    }

    // Backticks are the older spelling of the same thing, and behave the same
    // way: their body is a fresh context, so single quotes inside a backtick run
    // DO suppress expansion even when the whole run sits in double quotes.
    if (c === '`') {
      const close = matchingBacktick(source, i);
      if (close > i) {
        if (index <= close) {
          const body = source.slice(i + 1, close);
          return quoteContextAt(body, index - (i + 1));
        }
        i = close;
        continue;
      }
    }

    if (ctx === 'double') {
      if (c === '"') ctx = 'bare';
      continue;
    }
    if (c === "'") { ctx = 'single'; continue; }
    if (c === '"') { ctx = 'double'; continue; }

    // `(( … ))` is an ARITHMETIC command, where `<<` is a left shift rather
    // than a heredoc opener. Without this, `(( n = 1 << 2 ))` puts everything
    // after it in heredoc context — and heredoc context emits values unquoted.
    // (`$(( … ))` is already covered by the `$(` command-substitution branch.)
    // A placeholder INSIDE the expression gets `bare`, so it is self-quoted:
    // a syntax error rather than an injection, which is the safe direction.
    if (c === '(' && source[i + 1] === '(') {
      const close = matchingParen(source, i);
      if (close > i) {
        if (index <= close) return 'bare';
        i = close;
        continue;
      }
    }

    // `<<` opens a heredoc; `<<<` is a here-STRING (no body) — skip it.
    if (c === '<' && source[i + 1] === '<' && source[i + 2] !== '<') {
      let j = i + 2;
      let stripTabs = false;
      if (source[j] === '-') { stripTabs = true; j++; }
      while (j < source.length && (source[j] === ' ' || source[j] === '\t')) j++;
      const d = parseHeredocDelimiter(source, j);
      // Only a delimiter that is actually terminated later opens a body.
      if (d && hasHeredocTerminator(source, d.end, d.delim, stripTabs)) {
        pending.push({ delim: d.delim, literal: d.literal, stripTabs });
        i = d.end - 1;
      }
      continue;
    }
  }

  if (active) return active.literal ? 'heredoc-literal' : 'heredoc';
  return ctx;
}

/**
 * Spell a LITERAL value so that, dropped in at `context`, the shell yields
 * exactly that value as one word — whatever quoting the author already wrote
 * around the placeholder.
 *
 *   bare            → `'value'`   quote it ourselves (spaces/newlines are ours to protect)
 *   single          → `value`     with `'` → `'\''`; the author's quotes do the protecting
 *   double          → `value`     with `\ " $ \`` backslash-escaped
 *   heredoc         → `value`     with `\ $ \`` escaped; quotes are literal in a body
 *   heredoc-literal → `value`     verbatim — `<<'EOF'` expands nothing at all
 *
 * This is the literal-value sibling of {@link shellExpansionFor} (which spells
 * a `${VAR}` expansion for the same contexts). Getting it wrong is not a
 * cosmetic problem: emitting `shellEscape(value)` into a run the author already
 * single-quoted collapses the two openers into an empty string, closes the run,
 * and lets the remainder of the value be word-split as bare shell — which is
 * how a multi-line task prompt silently degraded to a single `#` argument.
 *
 * Caveat, unchanged from the shell itself: in either heredoc context a value
 * containing a line equal to the heredoc's delimiter ends the document early.
 * Nothing that can be written at the substitution site prevents that; put
 * untrusted multi-line values in a quoted argument rather than a heredoc.
 */
export function embedShellValue(value: string, context: QuoteContext): string {
  switch (context) {
    case 'single':
      // Close the run, emit an escaped quote, reopen — the shell concatenates
      // the adjacent pieces into one word.
      return value.replace(/'/g, "'\\''");
    case 'double':
      // Inside "…" only these four keep their special meaning.
      return value.replace(/[\\"$`]/g, m => '\\' + m);
    case 'heredoc':
      // An unquoted body still performs parameter/command substitution.
      return value.replace(/[\\$`]/g, m => '\\' + m);
    case 'heredoc-literal':
      return value;
    case 'bare':
    default:
      return shellEscape(value);
  }
}

/**
 * Spell a `${NAME}` expansion so that, dropped in at `context`, the shell
 * expands it to exactly one value — the same single argv element the old
 * inline `shellEscape(value)` substitution yielded.
 *
 *   bare   → `"${NAME}"`      quoted, so a value with spaces stays one word
 *   double → `${NAME}`        already inside quotes; adding more would break them
 *   single → `'"${NAME}"'`    close the single-quoted run, expand, reopen —
 *                             the shell concatenates the adjacent pieces
 *
 * Braces are mandatory: `{{secret.FOO}}BAR` must not become `$FOOBAR`.
 */
export function shellExpansionFor(expansion: string, context: QuoteContext, ref = expansion): string {
  // A heredoc body is not word-split and quote characters are literal there, so
  // the expansion must be BARE — `"${N}"` would write the quote characters into
  // the document itself (`KEY="v"` instead of `KEY=v`).
  if (context === 'heredoc') return expansion;
  if (context === 'heredoc-literal') {
    throw new Error(
      `templating: ${ref} appears inside a quoted heredoc (<<'EOF'), which performs no expansion — ` +
        `the credential would be written out as the literal text \`${expansion}\`. Unquote the ` +
        'delimiter (use <<EOF) so the shell expands it.',
    );
  }
  // Already inside double quotes: the expansion is protected from word
  // splitting, and adding quotes would terminate the enclosing string.
  if (context === 'double') return expansion;
  // Close the single-quoted run, expand, reopen it — the shell concatenates the
  // adjacent pieces into one word.
  if (context === 'single') return `'"${expansion}"'`;
  // Bare: quote it so a value containing spaces stays a single argv element.
  return `"${expansion}"`;
}
