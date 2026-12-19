/**
 * Mermaid draws `$$…$$` labels with KaTeX, which it imports lazily and does
 * not bundle. Mermaid 11 asks for katex ^0.16, whose releases before 0.18.2
 * carry GHSA-238p-pmpm-9mq7; the root `pnpm.overrides` gives it 0.18 instead.
 * This holds the two to the one call Mermaid makes
 * (`renderKatexUnsanitized` in mermaid's common utils): the KaTeX that
 * Mermaid resolves is the fixed one, and it still answers that call the way
 * Mermaid reads it.
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const fromClient = createRequire(import.meta.url);
const fromMermaid = createRequire(fromClient.resolve('mermaid'));

interface Katex {
  version: string;
  renderToString(tex: string, options: { throwOnError: boolean; displayMode: boolean; output: 'mathml' | 'htmlAndMathml' }): string;
}
const katex = fromMermaid('katex') as Katex;

/** Mermaid's call, verbatim: display mode, throw on a syntax error, newlines and the TeX annotation stripped. */
function asMermaidRenders(tex: string, output: 'mathml' | 'htmlAndMathml'): string {
  return katex
    .renderToString(tex, { throwOnError: true, displayMode: true, output })
    .replace(/\n/g, ' ')
    .replace(/<annotation.*<\/annotation>/g, '');
}

describe('the KaTeX Mermaid draws math labels with', () => {
  it('is a release with the GHSA-238p-pmpm-9mq7 fix (0.18.2 or later)', () => {
    const [major, minor, patch] = katex.version.split('.').map(Number);
    expect(major === 0 && (minor > 18 || (minor === 18 && patch >= 2))).toBe(true);
  });

  it('renders a label as MathML, the output Mermaid uses where the browser has MathML', () => {
    const out = asMermaidRenders('x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}', 'mathml');
    // `.katex` is the one KaTeX class Mermaid's styles select (`.node .katex path`);
    // 0.18 prefixed only KaTeX's inner layout classes.
    expect(out).toMatch(/^<span class="katex"><math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML" display="block">/);
    expect(out).toContain('<mfrac>');
    expect(out).toContain('<msqrt>');
    expect(out).not.toContain('<annotation');
    expect(out).not.toContain('katex-html');
  });

  it('renders HTML and MathML for legacyMathML / forceLegacyMathML', () => {
    const out = asMermaidRenders('\\int_0^1 x^2\\,dx', 'htmlAndMathml');
    expect(out).toContain('<math');
    expect(out).toContain('class="katex-html"');
  });

  it('throws on a syntax error, which Mermaid reports as a parse failure', () => {
    expect(() => asMermaidRenders('\\frac{1}{', 'mathml')).toThrow(/KaTeX parse error/);
  });
});
