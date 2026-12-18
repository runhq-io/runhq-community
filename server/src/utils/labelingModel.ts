/**
 * ONE transport for the small labeling calls the workspace makes to Claude
 * Haiku: naming a todo from its description, a job from its task, an agent
 * chat from the message that started it. Each caller brings its own system
 * prompt and its own validation of the answer; the wire is the same for all
 * of them, and lives here so it is fixed in one place.
 *
 * Resolution order, first answer wins:
 *   1. The server's model (`ModelRouter`): RunHQ AI on a plan that has it —
 *      the path that attributes the spend — else the coder CLI the owner
 *      signed in on this computer.
 *   2. Direct Anthropic API, when `anthropicApiKey` is configured.
 *   3. null — no answer. Every caller has a deterministic fallback; a name is
 *      never worth failing the request it belongs to.
 */
import type { ClaudeCallContext } from '@runhq/server-runtime';
import type { ServerModel } from '../services/modelProvider/ModelProvider.js';

/** Haiku: labeling is the cheapest, most latency-sensitive call the workspace makes. */
export const LABELING_MODEL = 'claude-haiku-4-5-20251001';
const REQUEST_TIMEOUT_MS = 10000;

/**
 * A model answer that is talking to us rather than labeling. Both callers
 * reject it and fall back — a label that reads "Sure, here's your label!" is
 * worse than the deterministic one.
 */
const CONVERSATIONAL_PREFIX = /^(I\s|I'|sorry|unfortunately|sure|yes|no|okay|hello|hi\s)/i;

export function looksConversational(text: string): boolean {
  return CONVERSATIONAL_PREFIX.test(text);
}

export interface LabelingModelDeps {
  /** The server's model seam (`RouteDeps.serverModel`). Null: a server wired without one. */
  model: ServerModel | null;
  /** Direct Anthropic key, used when the server's model gives no answer. */
  anthropicApiKey?: string | null;
  /** The requester's bearer, for RunHQ AI's attribution. */
  authToken?: string | null;
  /** Usage-attribution context forwarded to RunHQ AI. */
  proxyContext?: ClaudeCallContext;
}

export interface LabelingRequest {
  /** Log prefix identifying the caller, e.g. `TitleGen`. */
  caller: string;
  system: string;
  user: string;
  maxTokens: number;
}

function textFrom(data: unknown): string | null {
  const content = (data as { content?: { type: string; text?: string }[] } | null)?.content;
  return content?.find((b) => b.type === 'text')?.text?.trim() || null;
}

/** Ask the labeling model. Returns its raw text answer, or null when no path answered. */
export async function callLabelingModel(
  req: LabelingRequest,
  deps: LabelingModelDeps,
): Promise<string | null> {
  if (deps.model) {
    try {
      return await deps.model.text({
        role: 'labeling',
        caller: req.caller,
        system: req.system,
        user: req.user,
        model: LABELING_MODEL,
        maxTokens: req.maxTokens,
        timeoutMs: REQUEST_TIMEOUT_MS,
        cacheSystem: true,
        authToken: deps.authToken,
        ...(deps.proxyContext ? { context: deps.proxyContext } : {}),
      });
    } catch {
      // Logged by the router; a name falls through to the next path.
    }
  }

  if (deps.anthropicApiKey) {
    try {
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': deps.anthropicApiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          system: req.system,
          messages: [{ role: 'user', content: req.user }],
          max_tokens: req.maxTokens,
          model: LABELING_MODEL,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (resp.ok) {
        const answer = textFrom(await resp.json());
        if (answer) return answer;
      } else {
        const body = await resp.text().catch(() => '');
        console.warn(`[${req.caller}] Anthropic API returned ${resp.status}: ${body}`);
      }
    } catch (err) {
      console.warn(`[${req.caller}] Anthropic API labeling call failed:`, err);
    }
  }

  return null;
}
