/**
 * The `claude:answer` frame, for a Codex session.
 *
 * One frame answers whatever a turn is blocked on (the Claude backend's is
 * `{ toolUseId, answers?, response?, dismiss? }` — see ws/server.ts). Codex
 * blocks on two kinds of ask (appServer/codexAsks.ts), told apart by what the
 * frame carries:
 *
 *   { toolUseId, decision }             an approval's answer — `accept`,
 *                                       `acceptForSession`, `acceptAlways`,
 *                                       `decline` or `cancel`; the ask's
 *                                       `runhq:ask.decisions` lists which it takes
 *   { toolUseId?, answers?, response? } a question's answer, exactly as for Claude
 *   { toolUseId?, dismiss: true }       a question dismissed, or an approval declined
 */
import { sanitizeQuestionAnswers } from '../claudeSessions/questionAsk.js';
import { isCodexApprovalDecision } from './appServer/codexAsks.js';
import type { CodexChatSessionManager } from './CodexChatSessionManager.js';

/** The frame as it arrives: unchecked. */
export interface CodexAnswerFrame {
  [key: string]: unknown;
  toolUseId?: unknown;
  decision?: unknown;
  dismiss?: unknown;
  answers?: unknown;
  response?: unknown;
}

/** Hand the frame's answer to the session. False when it answers nothing that is open. */
export function answerCodexAsk(manager: Pick<CodexChatSessionManager, 'answerAsk' | 'answerApproval'>, sessionId: string, frame: CodexAnswerFrame): boolean {
  const toolUseId = typeof frame.toolUseId === 'string' && frame.toolUseId ? frame.toolUseId : null;
  if (frame.dismiss === true) return manager.answerAsk(sessionId, toolUseId, 'dismiss');
  if (frame.decision !== undefined) {
    // A decision names its ask: "approve whatever is open" is not something to guess at.
    return toolUseId !== null && isCodexApprovalDecision(frame.decision) && manager.answerApproval(sessionId, toolUseId, frame.decision);
  }
  return manager.answerAsk(sessionId, toolUseId, {
    answers: sanitizeQuestionAnswers(frame.answers),
    response: typeof frame.response === 'string' ? frame.response : undefined,
  });
}
