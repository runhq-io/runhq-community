/**
 * The `window.server` ambient global declaration now lives in @runhq/ui
 * at packages/ui/src/types/window.d.ts so that stores moved into the package
 * can typecheck against it.
 *
 * This file pulls the declaration back into the client's compilation via a
 * triple-slash reference. It MUST stay a pure declaration file (no runtime
 * import) so the bundler doesn't try to resolve a .d.ts at runtime.
 */
/// <reference types="@runhq/ui/src/types/window" />

export {};
