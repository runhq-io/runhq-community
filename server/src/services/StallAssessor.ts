/**
 * StallAssessor
 *
 * Pure-ish stall classification for JobActivityMonitor. Given a job id and a
 * StallContext snapshot (terminal + browser + chat), decide whether the job
 * is `needs_help`, `running`, `completed`, or `idle`.
 *
 * Two paths:
 *
 *  1. Deterministic shortcuts — cheap, reliable, no LLM call. These cover the
 *     "agent obviously asked the user something" cases: the askUser/ask_choice
 *     tool calls and a plain-text assistant message ending in '?'. We try these
 *     first so a working classification doesn't depend on Haiku being reachable.
 *
 *  2. Haiku inference — fallback when no shortcut matches. Throws on every
 *     failure path (network error, null result, unparseable JSON, invalid
 *     status). The monitor's failure backoff treats this as one retry; after
 *     MAX_CONSECUTIVE_ASSESSMENT_FAILURES it flips the job to needs_help with
 *     the DEGRADED_SUMMARY. We NEVER silently fall back to 'completed' — that
 *     would hide jobs that need the user.
 *
 * Extracted from server.ts so it's testable without spinning up a full
 * `createServer` wiring.
 */

import type { JobStatus } from '@runhq/server-protocol';
import type { ClaudeCallContext } from '@runhq/server-runtime';
import type { StallContext } from './JobActivityMonitor.js';

export interface StallAssessorDeps {
  callHaiku: (
    system: string,
    userPrompt: string,
    maxTokens?: number,
    context?: ClaudeCallContext,
  ) => Promise<string | null>;
  jobService: {
    get(jobId: string): { agentId?: string | null; channelId?: string | null; todoId?: string | null } | null | undefined;
  };
  agentService: {
    get(agentId: string): { name?: string | null } | null | undefined;
  };
}

export interface StallAssessment {
  status: JobStatus;
  summary: string;
  reason?: string;
  /** True when this classification came from a deterministic shortcut —
   *  hard transcript evidence that the agent asked the user something
   *  (askUser / ask_choice / a trailing '?'), not fuzzy Haiku inference.
   *  Consumers use this to let a definitively user-blocked job override a
   *  self-declared `running` heartbeat, while keeping Haiku heartbeat-gated. */
  deterministic?: boolean;
}

const HAIKU_SYSTEM_PROMPT = `You classify the current state of an AI agent's job based on terminal output and chat context. Respond with ONLY a JSON object, no other text.

Valid statuses:
- "needs_help": The agent is waiting for the user. This includes: a question on screen, an interactive prompt awaiting input, a confirmation request, a list of choices to pick from, an error or auth failure the user must resolve, or a crash.
- "running": A long-lived process is actively running (dev server, bot, watcher, build). The AI is not working but the process is alive and serving/watching.
- "completed": The task is genuinely finished. Either the agent is back at a non-interactive shell prompt ("$", "#", "%"), OR the agent is inside an interactive CLI/TUI (Claude Code, Codex, Gemini) and has printed a final result — a recap, a summary, a commit/push confirmation, "task complete", "let me know if you need anything else" — with NO specific question or choice pending. A finished task that ends with a generic "what's next?" idle prompt and no concrete question is completed, not needs_help.
- "idle": Nothing meaningful is happening — empty terminal or just a shell prompt with no recent work and no completed task to report.

Decision rule for an idle AI CLI (cli=claude / cli=codex / cli=gemini):
- Did the agent ask a SPECIFIC question, present a choice list, request a confirmation, or hit an error/auth failure it needs you to resolve?  → "needs_help"
- Did the agent just finish work and print a recap/summary/confirmation with no specific question, now sitting at its generic input prompt?  → "completed"
- An interactive CLI sitting at its prompt is NOT automatically needs_help. The presence of a TUI input box ("> Press up to recover prompt, type your response") is not itself a question — look at whether the agent's last substantive output is a question/choice (needs_help) or a completion report (completed).

Strong prior:
- If the most recent assistant message in chat ends with a question to the user (question mark, request for confirmation, list of options) AND no tool is currently executing, classify as "needs_help".

Concrete "needs_help" patterns on the terminal:
- Trailing "❯ ", "? ", "Y/n", "[y/N]" immediately after a question
- Strings like "Continue?", "Do you want to", "Which option", "Press any key"
- Numbered choice lists with a waiting cursor at the bottom
- An AI-CLI message that ends by asking the user something specific

Concrete "completed" patterns:
- Back at a bare shell prompt ("$ ", "# ", "% ") with task output above and no interactive prompt
- Exit code 0 reported, command finished, no further prompt visible
- An AI CLI that printed a task recap, summary, or "committed/pushed/done" report and is now idle at its input prompt with no specific question pending

Respond with a raw JSON object only. Do NOT wrap your response in markdown code fences (no \`\`\`json, no \`\`\`). Do not add any text before or after the JSON. The first character of your response must be { and the last must be }.

Respond: {"status":"...","summary":"<max 80 char description>"}`;

const VALID_STATUSES: ReadonlyArray<JobStatus> = ['completed', 'needs_help', 'running', 'idle'];

/**
 * Strip a leading/trailing markdown code fence from `text`, if present. Haiku
 * is instructed to return raw JSON, but in practice it sometimes wraps the
 * object in ```json ... ``` despite the system prompt. The live fixture
 * suite proved this is the dominant failure mode (every "unparseable JSON"
 * throw in the wild was a fenced response). We don't want every classification
 * to depend on the model fully obeying a prose instruction, so handle fences
 * defensively — accept both shapes.
 *
 * We also handle two messier shapes seen in the wild:
 *   - A fenced block followed by trailing prose: the model emits
 *     ```json {...} ``` and then keeps talking ("Wait, I need to
 *     reconsider..."), often truncated mid-sentence by max_tokens. The
 *     fence is no longer the whole string, so it must be matched
 *     non-anchored and the first fenced body taken.
 *   - A leading prose preamble before the JSON ("Here is the JSON: {...}").
 *
 * Strategy: take the first ```-fenced body if one exists anywhere, then
 * fall back to the first-`{`..last-`}` brace span. The brace span is also
 * applied after un-fencing in case the fenced body still has stray prose.
 */
function stripCodeFences(text: string): string {
  let s = text.trim();

  // First ```json ... ``` (or ``` ... ```) block ANYWHERE in the text — not
  // end-anchored, so a fence followed by trailing prose still yields the body.
  const fenceMatch = s.match(/```(?:[a-zA-Z0-9_-]+)?[ \t]*\n?([\s\S]*?)\n?```/);
  if (fenceMatch) {
    s = fenceMatch[1].trim();
  }

  // If it still isn't clean JSON, isolate the outermost brace span. Handles
  // prose preambles, fence-less trailing prose, and a stray closing fence
  // the regex above didn't consume.
  if (!s.startsWith('{') || !s.endsWith('}')) {
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first !== -1 && last > first) {
      s = s.slice(first, last + 1);
    }
  }

  return s;
}

/**
 * Run the deterministic shortcuts. Returns a classification when one fires,
 * or null when no shortcut matched and the caller should fall through to
 * Haiku. Exported separately so tests can drive it without stubbing Haiku.
 */
export function deterministicAssess(context: StallContext): StallAssessment | null {
  if (context.recentChat.length === 0) return null;

  const last = context.recentChat[context.recentChat.length - 1];
  const meta = last.metadata as Record<string, any> | undefined;

  // Ephemeral WS-broadcast metadata: choiceRequest set when ask_choice fires.
  if (meta?.choiceRequest) {
    return {
      status: 'needs_help',
      summary: meta.choiceRequest.question?.slice(0, 80) || 'Waiting for input',
      reason: 'deterministic: choiceRequest in last chat message',
      deterministic: true,
    };
  }

  // Ephemeral WS-broadcast metadata: askUser set when ask_user fires.
  if (last.role === 'assistant' && meta?.askUser) {
    return {
      status: 'needs_help',
      summary: (meta.askUser?.question || last.content).slice(0, 80),
      reason: 'deterministic: askUser metadata in last assistant message',
      deterministic: true,
    };
  }

  // DB-message shape: ask_choice / ask_user tool calls land here once the
  // ephemeral metadata is gone. The tool result output is the load-bearing
  // marker — it's a synchronous "Waiting for user response." sentinel.
  if (
    last.role === 'assistant' &&
    (meta?.toolName === 'ask_choice' || meta?.toolName === 'ask_user') &&
    typeof meta?.toolResult?.output === 'string' &&
    meta.toolResult.output.includes('Waiting for user response')
  ) {
    return {
      status: 'needs_help',
      summary: (meta.toolInput?.question || 'Waiting for input').slice(0, 80),
      reason: `deterministic: ${meta.toolName} tool waiting`,
      deterministic: true,
    };
  }

  // Plain-text assistant question with no tool metadata — end_turn that
  // happens to end in a '?'. JobActivityMonitor.gatherContext tail-slices
  // chat content so the trailing '?' survives long replies.
  //
  // Unlike ask_user / ask_choice (synchronous sentinels — the agent loop is
  // genuinely PAUSED, terminal state is irrelevant), a plain end_turn '?' is
  // only WEAK evidence of a live block: the agent yielded its turn and may
  // have kept working in the terminal, where the user has since resolved the
  // question and the agent printed a completion report. When a terminal
  // session exists it can corroborate or contradict the stale chat question,
  // so we must NOT hard-classify needs_help here — defer to the Haiku path,
  // whose system prompt already weighs the "ends with '?'" strong prior
  // AGAINST a visible terminal completion report. The deterministic verdict
  // is only authoritative when chat is the ONLY surface (no terminal to
  // check); a Haiku-unreachable failure there still surfaces (degraded →
  // needs_help) rather than silently hiding a blocked agent.
  if (
    last.role === 'assistant' &&
    !meta?.toolName &&
    last.content &&
    last.content.trimEnd().endsWith('?') &&
    context.terminalSnapshots.length === 0
  ) {
    return {
      status: 'needs_help',
      summary: last.content.slice(0, 80),
      reason: 'deterministic: last assistant message ends with question mark',
      deterministic: true,
    };
  }

  return null;
}

/**
 * Build the user prompt fed to Haiku from a StallContext. Pulled out so tests
 * can inspect what we'd send without invoking the LLM.
 */
export function buildHaikuPrompt(context: StallContext): string {
  const parts: string[] = [];

  if (context.terminalSnapshots.length > 0) {
    parts.push('Terminal sessions:');
    for (const t of context.terminalSnapshots) {
      const cliLabel = t.detectedCli ? `, cli=${t.detectedCli}` : '';
      parts.push(`  [${t.label}${cliLabel}]:`);
      parts.push(t.lastLines ? t.lastLines.slice(-2000) : '(no output)');
    }
  }

  if (context.recentChat.length > 0) {
    parts.push('Recent chat:');
    for (const m of context.recentChat.slice(-5)) {
      parts.push(`  ${m.role}: ${m.content}`);
    }
  }

  return parts.join('\n');
}

/**
 * Full assessment: deterministic shortcut first, Haiku fallback otherwise.
 * Throws on any Haiku-path failure so the monitor's failure backoff kicks in.
 */
export async function assessStall(
  deps: StallAssessorDeps,
  jobId: string,
  context: StallContext,
): Promise<StallAssessment> {
  const det = deterministicAssess(context);
  if (det) return det;

  const userPrompt = buildHaikuPrompt(context);
  if (userPrompt.length === 0) {
    // No context = nothing to classify. Throwing lets the monitor's
    // failure backoff handle it; silently returning 'completed' here would
    // hide jobs that need the user.
    throw new Error('assessStall: no context available (no terminals, no chat, no browser)');
  }

  // Attribute Haiku usage to the originating agent / task / channel / job so
  // it lands in the admin /usage breakdown under the right entity.
  const job = deps.jobService.get(jobId);
  const agent = job?.agentId ? deps.agentService.get(job.agentId) : null;
  const haikuContext: ClaudeCallContext = {};
  if (job?.agentId) haikuContext.agentId = job.agentId;
  if (agent?.name) haikuContext.agentLabel = agent.name;
  if (job?.channelId) haikuContext.channelId = job.channelId;
  if (job?.todoId) haikuContext.taskId = job.todoId;
  haikuContext.jobId = jobId;

  // 256, not 128: the status+summary JSON is ~40 tokens, but Haiku
  // occasionally prepends a fence or a sentence of self-talk before the
  // object. At 128 that fluff truncated the JSON itself mid-string, which
  // then failed to parse and counted toward the degraded-summary backoff.
  // The extra headroom lets a complete object land even when the model is
  // chatty; stripCodeFences discards the surrounding noise.
  const result = await deps.callHaiku(HAIKU_SYSTEM_PROMPT, userPrompt, 256, haikuContext);
  if (!result) {
    throw new Error('assessStall: callHaiku returned null/empty result');
  }

  let parsed: { status?: unknown; summary?: unknown };
  try {
    parsed = JSON.parse(stripCodeFences(result));
  } catch {
    throw new Error(`assessStall: Haiku returned unparseable JSON: ${result.slice(0, 200)}`);
  }

  if (typeof parsed.status !== 'string' || !VALID_STATUSES.includes(parsed.status as JobStatus)) {
    throw new Error(`assessStall: Haiku returned invalid status: ${JSON.stringify(parsed).slice(0, 200)}`);
  }

  return {
    status: parsed.status as JobStatus,
    summary: (typeof parsed.summary === 'string' ? parsed.summary : '').slice(0, 80),
    reason: `haiku inference: "${result.slice(0, 200)}"`,
  };
}
