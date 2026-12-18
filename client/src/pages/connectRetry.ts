/**
 * connectRetry — pure policy for deciding whether a failed or stalled WebSocket
 * connect to a workspace server should be RIDDEN OUT versus surfaced as a
 * terminal error.
 *
 * A workspace machine is briefly unreachable in two normal situations:
 *   - cold-booting from auto-suspend, and
 *   - restarting onto a new image,
 * during which Fly's edge proxy reports `could not find a good candidate within
 * N attempts at load balancing` and inbound connections hang or are refused.
 * That window can outlast the client's 35s connect watchdog, so a transient
 * blip dead-ends the user on "Server may be unresponsive" when simply waiting a
 * little longer would connect (the machine comes up and the proxy picks it up).
 *
 * Riding it out re-enters ServerPage's bounded starting-poll (`isStarting`),
 * which re-attempts session+connect every few seconds until the machine is
 * routable again or a wall-clock deadline trips. The DEADLINE — not these
 * predicates — is the safety bound, so a genuinely dead machine still surfaces
 * an error; that lets this stay liberal about what counts as transient.
 */

// Substrings (matched case-insensitively) that mark a connect failure as a
// transient reachability problem rather than a permanent misconfiguration.
const RETRYABLE_CONNECT_SIGNALS = [
  'token not valid', // a server mid-boot hasn't loaded session-verify keys yet
  'not valid for this server',
  'connection error',
  'timeout',
  'timed out',
  'fetch failed',
  'load balanc', // Fly: "could not find a good candidate ... at load balancing"
  'good candidate',
  'no candidate',
  'econnrefused',
  'econnreset',
  'socket hang up',
  'network',
  '502',
  '503',
  '504',
];

/**
 * True when a WS-connect error message looks like a transient reachability
 * failure (machine cold-booting/restarting, edge proxy has no candidate yet) as
 * opposed to a terminal one (auth/permission/not-found, which are resolved at
 * the session layer before connect is even attempted).
 */
export function isRetryableConnectError(message: string | null | undefined): boolean {
  if (!message) return false;
  const m = message.toLowerCase();
  return RETRYABLE_CONNECT_SIGNALS.some((s) => m.includes(s));
}

export interface RideOutConnectFailureInput {
  /**
   * The failure was an AbortError — navigation/teardown, or the session fetch's
   * own 60s abort. Never ride those out; they are not "machine unreachable".
   */
  isAbort: boolean;
  /** The connect error message to classify. */
  message: string | null | undefined;
  /** The bounded poll deadline has already elapsed — stop riding, surface error. */
  deadlineExceeded: boolean;
}

/**
 * Decide whether a connect failure that THREW should re-enter the starting-poll
 * (the machine is briefly unreachable) instead of erroring out.
 */
export function shouldRideOutConnectFailure(i: RideOutConnectFailureInput): boolean {
  if (i.isAbort) return false;
  if (i.deadlineExceeded) return false;
  return isRetryableConnectError(i.message);
}

/**
 * Decide whether a connect STALL — the 35s connecting watchdog fired without
 * any throw — should re-enter the starting-poll instead of erroring. A stall has
 * no message to classify, so we ride it out only when the BE's pre-connect
 * `/info` probe already flagged the machine as transiently unreachable
 * (`machineUnresponsive`) — the cold-boot / restart signature — and the deadline
 * hasn't tripped.
 */
export function shouldRideOutConnectStall(i: {
  machineUnresponsive: boolean;
  deadlineExceeded: boolean;
}): boolean {
  return i.machineUnresponsive && !i.deadlineExceeded;
}
