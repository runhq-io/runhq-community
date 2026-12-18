/**
 * Typed accessor for the `window.server` bridge that both clients install.
 *
 * Every renderer (web `client/`, native `apps/mobile/`) calls
 * {@link initServerApi} at boot and attaches the result to `window.server`;
 * stores and hooks in this package then reach it through that global rather
 * than importing a singleton (there isn't one — the api instance is created by
 * the host app so tests can install a fake).
 *
 * Historically every consumer hand-rolled its own `(window as any).server?.…`
 * read, which is why so many files sit on the boundary-check allowlist. New
 * shared code should import from here instead: the untyped global read is
 * confined to this one module, and callers get a typed, optional `ServerApi`.
 *
 * Reads through `globalThis.window` rather than a bare `window` so it resolves
 * identically under React Native (where `window === globalThis`), in jsdom, and
 * in a bare Node test process where no `window` exists at all.
 */
import type { ServerApi } from './serverApi';

/**
 * The installed bridge, or `undefined` when the host app hasn't booted one
 * (tests that don't need it, or a renderer before `initServerApi`). Callers
 * MUST treat every sub-namespace as optional: an older workspace server can be
 * missing endpoints a newer client knows about.
 */
export function serverBridge(): Partial<ServerApi> | undefined {
  const holder = globalThis as unknown as { window?: { server?: Partial<ServerApi> }; server?: Partial<ServerApi> };
  return holder.window?.server ?? holder.server;
}
