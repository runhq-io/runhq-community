/**
 * Auth-token resolution for the JobActivityMonitor's server-internal Haiku
 * stall assessment (`callHaiku`).
 *
 * The monitor is a BACKGROUND SERVER TASK, not a user request. It must not
 * depend on scavenging a user session token via
 * `ToolLoopRunner.getLatestAuthToken()`: that returns `undefined` whenever no
 * agent run has stored a non-empty user bearer — system/workflow-initiated
 * jobs store `''` (`ToolLoopRunner.run()`: `authTokens.set(id, token || '')`),
 * and `getLatestAuthToken()` skips empty strings.
 *
 * With no bearer, `buildProxyHeaders` emits no `Authorization` header, the
 * prod BE `/api/claude/tools` proxy 401s, `callHaiku` returns `null`,
 * `assessStall` throws, and after MAX_CONSECUTIVE_ASSESSMENT_FAILURES the
 * monitor parks the (often already-finished) job at `needs_help` with the
 * "monitoring degraded — agent may need attention" summary — the exact bug
 * seen in the field.
 *
 * The workspace server's own `SERVER_TOKEN` is the correct identity for a
 * server-internal cloud call (already the pattern for the cloud browser pool
 * in server.ts), so fall back to it. Prefer a real user bearer when present
 * so usage stays attributed to the acting user; only fall back when there is
 * genuinely no user token. Returns `undefined` only when neither exists (dev
 * mode, where the proxy permits an unauthenticated call).
 */
export function resolveMonitorAuthToken(
  userToken: string | undefined,
  serverToken: string | null | undefined,
): string | undefined {
  return userToken || serverToken || undefined;
}
