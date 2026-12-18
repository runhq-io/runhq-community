/**
 * The coder a build that was asked for before its workspace existed goes to,
 * decided the moment the workspace can answer.
 *
 * The person chose a coder on the welcome screen, before there was a
 * workspace to ask whether it was signed in. Launching on that choice blind
 * put a first-time user's very first job on "Sign in to Claude" — after they
 * had paid and waited for a machine. So, once the workspace is up:
 *
 *   - their choice when it can run, or another coder that is signed in
 *     (`chooseCoder`, the rule every one-click job follows);
 *   - none signed in: the RunHQ pool, when it is on for this server, has room,
 *     and nobody here has taken it off. It runs Claude Code, and Codex while
 *     it holds ChatGPT accounts, with no sign-in;
 *   - otherwise their choice as it stands, whose job asks for the sign-in.
 *
 * Every read that fails falls through to the person's choice: this step can
 * only make a launch better informed, never stop it.
 */
import type { ClaudeAccountsSnapshot, RunhqInferenceView } from '@runhq/server-protocol';
import { chooseCoder, type CoderAvailability } from './coderAvailability';
import type { BuildCoderId } from './coders';

export interface LaunchCoderDeps {
  readAvailability(): Promise<CoderAvailability>;
  /** The workspace's Claude accounts; rejects for a viewer who may not see them. */
  readAccounts(): Promise<ClaudeAccountsSnapshot>;
  addRunhqPool(): Promise<unknown>;
}

/** On for this server, never added here, with room. One someone set aside or removed is theirs to bring back. */
export function poolIsTakeable(runhq: RunhqInferenceView | null | undefined): boolean {
  return !!runhq && !runhq.added && !runhq.declined && runhq.available !== false;
}

export async function resolveLaunchCoder(chosen: BuildCoderId, deps: LaunchCoderDeps): Promise<BuildCoderId> {
  const first = chooseCoder(chosen, await deps.readAvailability());
  if (!first.blocked) return first.coder;
  const accounts = await deps.readAccounts().catch(() => null);
  if (!poolIsTakeable(accounts?.runhq)) return first.coder;
  const added = await deps.addRunhqPool().then(() => true, () => false);
  if (!added) return first.coder;
  return chooseCoder(chosen, await deps.readAvailability()).coder;
}
