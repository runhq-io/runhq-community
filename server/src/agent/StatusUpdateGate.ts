/**
 * StatusUpdateGate.ts — the impure orchestrator for the ticket-status-update
 * gate. Runs the three layers in order and returns one of three outcomes:
 *
 *   1. validateCharset    (pure, deterministic)          — `blocked` on failure
 *   2. scrubKnownSecrets  (pure, deterministic)          — redact known values
 *   3. LLM screen         (deny-by-default classifier)   — see below
 *
 * The LLM screen is one structured call on the server's model
 * (`services/modelProvider/ModelRouter.ts`): RunHQ AI on a plan that has it,
 * else the coder CLI the owner signed in on this computer — never a raw key.
 *
 * The outcome distinguishes two failure modes that must NOT be conflated:
 *
 *   - `blocked`     — the screen produced a verdict and judged the text unsafe
 *                     (a real leak). Rephrasing can clear it.
 *   - `unavailable` — the screen could NOT produce a verdict: no model to
 *                     ask (none wired, or nothing signed in), a refusal
 *                     (out of credits), an outage, a timeout, or a reply
 *                     with no usable result. Rephrasing can NEVER clear this,
 *                     so surfacing it as `blocked` (and telling the agent to
 *                     "rephrase") wedges the job in an infinite retry loop.
 *
 * The gate NEVER fails open — an `unavailable` outcome still means the message
 * is NOT delivered. It only lets callers surface a transient, non-content error
 * so the agent stops trying to reword its way past a platform outage. This
 * mirrors the inbound InjectionGuardService `safe | unsafe | unavailable`
 * verdict (WidgetService.requireSafeForAutoAssignment).
 */

import { NoModelProviderError, type ServerModel } from '../services/modelProvider/ModelProvider.js';
import {
  validateCharset,
  scrubKnownSecrets,
  buildStatusScreenRequest,
  parseStatusVerdict,
  STATUS_SCREEN_TOOL,
  type ScrubOptions,
  type ScreenMode,
} from './statusUpdateScreen.js';

/** Model used for the screen — same tier as PR audit. */
const SCREEN_MODEL = 'claude-sonnet-4-6';
const SCREEN_TIMEOUT_MS = 20_000;

export interface StatusUpdateGateContext extends ScrubOptions {
  /** The server's model (`RouteDeps.serverModel`). Null: nothing to screen with. */
  model: ServerModel | null;
  /** Bearer for RunHQ AI's attribution (a user token); the provider's own identity when absent. */
  authToken?: string;
  /**
   * Screening policy. `status` (default) is the strict one-way customer status
   * update used by `runhq milestone` / legacy `post-to-widget`; `conversational`
   * is the relaxed live-chat policy used by `runhq say` (allows questions /
   * prompting the user, still blocks secret/code/path leaks).
   */
  mode?: ScreenMode;
}

export interface StatusUpdateOutcome {
  /**
   * `cleared`     — safe to deliver (`text` holds the scrubbed message).
   * `blocked`     — the screen judged the content unsafe; rephrasing may clear it.
   * `unavailable` — the screen could not render a verdict (infra/outage); NOT a
   *                 content problem. Still not delivered, but callers should
   *                 surface a transient error, never a "rephrase" instruction.
   */
  outcome: 'cleared' | 'blocked' | 'unavailable';
  /** The scrubbed text (only meaningful when cleared). */
  text: string;
  reasons: string[];
}

export async function screenStatusUpdate(
  raw: string,
  ctx: StatusUpdateGateContext,
): Promise<StatusUpdateOutcome> {
  // Layer 1 — charset. Block before the scrubber or model ever see the input.
  const charset = validateCharset(raw);
  if (!charset.ok) {
    return { outcome: 'blocked', text: '', reasons: [charset.reason] };
  }

  // Layer 2 — deterministic scrub of known sensitive values.
  const scrubbed = scrubKnownSecrets(raw.normalize('NFC'), ctx);

  // Layer 3 — deny-by-default LLM screen on the scrubbed text.
  if (!ctx.model) {
    // No model wired → cannot screen. Not delivered, but this is an
    // environment gap, not a content block — report it as unavailable.
    return { outcome: 'unavailable', text: '', reasons: ['screening unavailable (no AI configured)'] };
  }

  const { system, user } = buildStatusScreenRequest(scrubbed.text, ctx.mode ?? 'status');

  let input: Record<string, unknown>;
  try {
    input = await ctx.model.structured({
      role: 'screen',
      caller: 'Status Screen',
      system,
      user,
      tool: STATUS_SCREEN_TOOL,
      maxTokens: 512,
      model: SCREEN_MODEL,
      timeoutMs: SCREEN_TIMEOUT_MS,
      authToken: ctx.authToken,
    });
  } catch (err) {
    // The screen never ran (an outage, out of credits, a timeout, no usable
    // reply, nothing signed in), so there is no verdict. This is NOT a content
    // block — it must never surface to the agent as "rephrase" (which can't
    // clear an outage and wedges the job in an infinite retry loop).
    const why = err instanceof NoModelProviderError ? `screening unavailable: ${err.message}` : 'screening temporarily unavailable';
    return { outcome: 'unavailable', text: '', reasons: [why] };
  }
  const verdict = parseStatusVerdict(input);
  if (!verdict.safe) {
    // A real verdict said unsafe — this IS a content block; rephrasing helps.
    return { outcome: 'blocked', text: '', reasons: verdict.reasons };
  }
  return { outcome: 'cleared', text: scrubbed.text, reasons: [] };
}
