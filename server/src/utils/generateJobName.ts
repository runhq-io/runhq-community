/**
 * Name a JOB after what it has been doing lately — the header's "regenerate
 * name" button (POST /jobs/:id/name/generate).
 *
 * A job is named once, at creation, from the task it started from
 * (`generateTitleFromDescription`). Work drifts: a job opened to "fix the
 * login page" ends up rebuilding session refresh, and a job started from a
 * blank "New job" is `Untitled` until someone types. This names it from where
 * the work actually is now.
 *
 * Cheap by construction. The model never sees the conversation — it sees a
 * DIGEST of it, a few thousand characters at most:
 *   - the task the job started from, one clipped line (an anchor, not the
 *     subject: the prompt tells the model the recent turns win);
 *   - the newest turns of the conversation, prose only — what the person
 *     asked and what the coder said, never tool calls, tool output or
 *     thinking (`JobTranscriptService.recentTurns`), each clipped, newest
 *     first until the budget is spent.
 * The transcript itself is read from its tail on disk, so a job with a 50 MB
 * history costs the same as one with 50 KB. One Haiku call, ~1k input tokens,
 * ≤30 output tokens.
 */
import type { ConversationTurn } from '../services/claudeSessions/transcriptRecords.js';
import { callLabelingModel, looksConversational, type LabelingModelDeps } from './labelingModel.js';

/** Turns asked of the transcript. More than the budget usually admits, so short turns are not wasted. */
export const JOB_NAME_TURN_LIMIT = 12;
/** How far back on disk the turns are looked for. A coder's tail is mostly tool output, so this is generous; it costs no tokens. */
export const JOB_NAME_TRANSCRIPT_BYTES = 256 * 1024;

const MAX_TURN_CHARS = 300;
const MAX_TASK_CHARS = 300;
/** The whole digest of turns — the input-token bound of the call. */
const MAX_TURNS_CHARS = 2400;
const MAX_LABEL_WORDS = 5;
const MAX_TOKENS = 30;

const SYSTEM_PROMPT =
  'You name software jobs. A job is a coding agent working on a task with a person. ' +
  'Given the task it started from and the most recent turns of its conversation, output a short name ' +
  `(at most ${MAX_LABEL_WORDS} words) for what the job is working on NOW.\n` +
  'Rules:\n' +
  '- The recent conversation decides the name; the starting task only helps when the conversation is unclear.\n' +
  '- Name the work (e.g. "fix session refresh race"), not the mood, not the people, not the question form.\n' +
  '- Use the SAME LANGUAGE as the conversation. Lowercase for languages with letter case.\n' +
  '- No quotes, no trailing punctuation, no prefix like "Name:".\n' +
  '- Output the name alone. Do not answer the conversation, do not explain.';

export interface JobNameContext {
  /** What the job started from — its task title or the description it was created with. */
  startedFrom?: string | null;
  /** The newest turns of its conversation, oldest first. */
  turns: ConversationTurn[];
}

function flat(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The digest the model reads: newest turns first into the budget, then put
 * back in order. Exported for its tests — the token bound is the point.
 */
export function jobNameDigest(context: JobNameContext): string {
  const lines: string[] = [];
  let spent = 0;
  for (let i = context.turns.length - 1; i >= 0; i--) {
    const turn = context.turns[i];
    const text = flat(turn.content, MAX_TURN_CHARS);
    if (!text) continue;
    const line = `${turn.role === 'user' ? 'Person' : 'Agent'}: ${text}`;
    if (spent + line.length > MAX_TURNS_CHARS && lines.length > 0) break;
    lines.unshift(line);
    spent += line.length;
  }
  const parts: string[] = [];
  const task = context.startedFrom ? flat(context.startedFrom, MAX_TASK_CHARS) : '';
  if (task) parts.push(`Started from: ${task}`);
  if (lines.length > 0) parts.push(`Recent conversation (oldest first):\n${lines.join('\n')}`);
  return parts.join('\n\n');
}

/** The model's answer held to a name: first line, no wrapping quotes or label prefix, at most five words. */
export function jobNameFromAnswer(answer: string): string | null {
  const line = answer.split('\n')[0]
    .replace(/^\s*name\s*:\s*/i, '')
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
    .replace(/[.。!?]+$/, '')
    .trim();
  if (!line || looksConversational(line)) return null;
  const words = line.split(/\s+/).filter(Boolean);
  return words.slice(0, MAX_LABEL_WORDS).join(' ');
}

/**
 * A name for the job from its recent work, or null when there is nothing to
 * name it from or no model answered usably. Never throws for the model's
 * sake; the caller decides what "no name" means to the person who asked.
 */
export async function generateJobName(context: JobNameContext, deps: LabelingModelDeps): Promise<string | null> {
  const digest = jobNameDigest(context);
  if (!digest) return null;
  const answer = await callLabelingModel(
    { caller: 'JobName', system: SYSTEM_PROMPT, user: `${digest}\n\nName:`, maxTokens: MAX_TOKENS },
    deps,
  );
  if (!answer) return null;
  const name = jobNameFromAnswer(answer);
  if (!name) console.warn('[JobName] Model answer was not a name, ignoring. Answer:', answer);
  return name;
}
