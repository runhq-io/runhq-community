import { colors } from './colors';

/**
 * camelCase → kebab-case for CSS variable names.
 * `cardForeground` → `card-foreground`.
 */
function toKebab(name: string): string {
  return name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

/**
 * Emit a `:root { ... }` block of CSS custom properties that mirrors the typed
 * design tokens. This is the bridge between the TypeScript source of truth
 * (consumed directly by React Native) and the CSS-var consumers (web client
 * and RunHQ desktop).
 *
 * The output is byte-stable for a given input (no Date.now, no Math.random) and
 * is intended to be injected once at app boot (`<style>{tokensAsCss()}</style>`)
 * or hashed and emitted at build time.
 *
 * Invariant: the variable names + values emitted here must match the `:root`
 * block in `client/src/index.css` exactly. If you change a token value, the web
 * app's existing `var(--name)` references continue to work — that's the whole
 * point. If you rename or remove a token, audit web/desktop usages first.
 */
export function tokensAsCss(): string {
  const lines: string[] = [':root {'];

  for (const [name, value] of Object.entries(colors)) {
    lines.push(`  --${toKebab(name)}: ${value};`);
  }

  lines.push('}');
  return lines.join('\n');
}
