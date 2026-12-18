/**
 * The credential of the OpenAI-compatible endpoint (`POST /openai/v1/chat/completions`, OpenAIAdapter.ts), which the
 * voice provider (Vapi) calls as an assistant's custom LLM. It used to answer anyone who named an `agent_id`, and drove
 * that agent with the caller's text. Now each LLM URL this server hands out (`external-channels.ts`, after its own
 * permission and privacy checks on the agent) carries a token bound to that one agent: an HMAC under this server's
 * job-token secret, which only this server can make. No secret configured: no token is issued and none verifies.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const PURPOSE = 'runhq-openai-llm:v1:';

/** The token for `agentId`'s LLM URL, or null when this server has no secret to sign with. */
export function openAiLlmToken(secret: string | null | undefined, agentId: string): string | null {
  if (!secret || !agentId) return null;
  return createHmac('sha256', secret).update(PURPOSE + agentId).digest('base64url');
}

/** Whether `token` is this server's token for `agentId`. */
export function verifyOpenAiLlmToken(secret: string | null | undefined, agentId: string, token: string | null | undefined): boolean {
  const expected = openAiLlmToken(secret, agentId);
  if (!expected || !token) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The LLM URL for `agentId` on `baseUrl`, carrying its token; null when no token can be made. */
export function openAiLlmUrl(baseUrl: string, secret: string | null | undefined, agentId: string): string | null {
  const token = openAiLlmToken(secret, agentId);
  if (!token) return null;
  return `${baseUrl.replace(/\/$/, '')}/openai/v1/chat/completions?agent_id=${encodeURIComponent(agentId)}&token=${encodeURIComponent(token)}`;
}
