/**
 * Which coding agent a job should be handed to, given which ones the
 * workspace is actually signed in to.
 *
 * Why this exists: a one-click "Have an agent do it" used to mint every job on
 * Claude Code. In a workspace signed in to Codex only, that job opened on
 * "Sign in to Claude" and sat there until the person switched it by hand —
 * the click had dispatched an agent that could not run. The person's
 * preference (`readPreferredCoder`) still comes first; it just no longer wins
 * over a fact the workspace already knows.
 *
 * Kept pure (no React, no bridge) so every branch of the decision is a unit
 * test, and the hook that reads the sign-in state (`useCoderAvailability`) has
 * nothing to decide.
 */
import { BUILD_CODERS, type BuildCoderId } from './coders';

/**
 * One coder's sign-in on this workspace, as far as we know it.
 *
 * `unknown` is a FAILED read (not connected, refused, an older server) — it is
 * never read as "signed out", because a workspace that could not be asked is
 * not a workspace known to be signed out, and saying so would be a lie.
 */
export type CoderSignIn = 'checking' | 'signed-in' | 'signed-out' | 'unknown';

export type CoderAvailability = Readonly<Record<BuildCoderId, CoderSignIn>>;

export interface CoderChoice {
  /** Who the job goes to — while `pending`, who it would go to as things stand. */
  coder: BuildCoderId;
  /**
   * The answer still depends on a sign-in that is being read. Nothing may be
   * dispatched on a pending choice: the guess is exactly the bug this fixes.
   */
  pending: boolean;
  /** The coder is known NOT to be signed in — its job will wait for a sign-in. */
  blocked: boolean;
}

function settled(coder: BuildCoderId, signIn: CoderSignIn): CoderChoice {
  return { coder, pending: signIn === 'checking', blocked: signIn === 'signed-out' };
}

/**
 * The coder for a job:
 *
 *   - `picked` — what the person chose for THIS job — is final, signed in or
 *     not (the caller says so when it is not);
 *   - otherwise the preferred coder when it is signed in, or when we could not
 *     find out (`unknown` is not evidence to override a preference on);
 *   - otherwise the first coder (roster order) that IS signed in;
 *   - otherwise — none signed in — the preferred one, `blocked`.
 *
 * A coder whose sign-in is still `checking` holds the answer back only where
 * it could change it: a signed-in preference decides at once.
 */
export function chooseCoder(preferred: BuildCoderId, availability: CoderAvailability, picked: BuildCoderId | null = null): CoderChoice {
  if (picked) return settled(picked, availability[picked]);
  const own = availability[preferred];
  if (own !== 'signed-out') return settled(preferred, own);
  const others = BUILD_CODERS.filter((c) => c.id !== preferred);
  const signedIn = others.find((c) => availability[c.id] === 'signed-in');
  if (signedIn) return settled(signedIn.id, 'signed-in');
  if (others.some((c) => availability[c.id] === 'checking')) return { coder: preferred, pending: true, blocked: false };
  return { coder: preferred, pending: false, blocked: true };
}

/** The same state for every coder — what a hook starts from. */
export function uniformAvailability(signIn: CoderSignIn): CoderAvailability {
  return Object.fromEntries(BUILD_CODERS.map((c) => [c.id, signIn])) as Record<BuildCoderId, CoderSignIn>;
}
