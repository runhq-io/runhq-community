/**
 * Shared helper for constructing the HTTP headers sent to the backend
 * `/api/claude/tools` proxy endpoint.
 *
 * Every code path that invokes `/api/claude/tools` (ClaudeApiService and the
 * few direct `fetch()` call sites in AgentRunner / GroupChatService) MUST
 * route their headers through this helper so that:
 *
 *   1. `X-Server-Id` is always present — the backend uses this to attribute
 *      usage events to the originating workspace server (ws_...).
 *   2. Optional context (task / channel / agent / conversation) is attached
 *      consistently, URL-encoded, and length-capped, so the admin `/usage`
 *      page can render complete per-task / per-agent breakdowns.
 *   3. A call carrying a user's token to the BE also carries this workspace's
 *      attestation (`X-Server-Token`, see cloudAttestation.ts) — and a call to
 *      any other origin never does.
 *
 * Adding a new field: update `ClaudeCallContext` in
 * `packages/runtime/src/ToolAgentLoop.ts`, then add the mapping here.
 */

import type { ClaudeCallContext } from '@runhq/server-runtime';
import { cloudAttestationHeaders } from './cloudAttestation.js';

/**
 * HTTP headers must be ASCII. Labels can legally contain Unicode, so we
 * URL-encode first and then truncate at 512 bytes. The cap keeps one
 * extravagant label from blowing the header budget.
 */
const LABEL_MAX_LEN = 512;

function encodeLabel(s: string): string {
  return encodeURIComponent(s).slice(0, LABEL_MAX_LEN);
}

/**
 * Build the header set for a `/api/claude/tools` request.
 *
 * @param url        The exact URL the request goes to — decides whether the
 *                   workspace attestation is attached (only to the BE).
 * @param authToken  Session token (Bearer). Omit in dev; required in prod.
 * @param context    Optional usage-attribution context. Undefined fields
 *                   produce no header (so downstream can tell "unknown" from
 *                   "empty string").
 */
export function buildProxyHeaders(
  url: string,
  authToken: string | undefined,
  context?: ClaudeCallContext,
): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(authToken ? { 'Authorization': `Bearer ${authToken}`, ...cloudAttestationHeaders(url) } : {}),
    // Preference order: SERVER_ID (ws_... canonical workspace ID) >
    // FLY_MACHINE_ID (exotic envs without SERVER_ID) > 'local' (dev mode).
    'X-Server-Id': process.env.SERVER_ID || process.env.FLY_MACHINE_ID || 'local',
    ...(context?.taskId         ? { 'X-Task-Id':         context.taskId }                    : {}),
    ...(context?.taskLabel      ? { 'X-Task-Label':      encodeLabel(context.taskLabel) }    : {}),
    ...(context?.channelId      ? { 'X-Channel-Id':      context.channelId }                 : {}),
    ...(context?.channelLabel   ? { 'X-Channel-Label':   encodeLabel(context.channelLabel) } : {}),
    ...(context?.agentId        ? { 'X-Agent-Id':        context.agentId }                   : {}),
    ...(context?.agentLabel     ? { 'X-Agent-Label':     encodeLabel(context.agentLabel) }   : {}),
    ...(context?.conversationId ? { 'X-Conversation-Id': context.conversationId }            : {}),
    ...(context?.jobId          ? { 'X-Job-Id':          context.jobId }                     : {}),
  };
}
