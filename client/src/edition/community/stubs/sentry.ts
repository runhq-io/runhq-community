/**
 * Community edition stand-in for `@/lib/sentry` (client/build-config/edition.ts).
 * The original reports errors to RunHQ's error monitoring. RunHQ Community has
 * no telemetry: nothing is reported, and the monitoring SDK is in neither the
 * bundle nor the tree.
 * The app's exports, with the original's types (stubs.contract.test.ts holds
 * them to it); none of its code is in a Community bundle.
 */

export function initSentry(_env?: Record<string, string | boolean | undefined>): boolean {
  return false;
}

export function captureRenderError(_error: Error, _componentStack: string | null | undefined): void {}
