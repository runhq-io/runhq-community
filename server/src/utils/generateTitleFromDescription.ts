/**
 * Generate a short title (≤5 words) from free-form text using Claude Haiku,
 * with deterministic fallbacks. Shared by:
 *   - POST /todos          → auto-title todos when only a description was given
 *   - POST /jobs           → auto-name jobs from their backing todo or from
 *                            the inline description (QuickTask "+ New Agent")
 *
 * Resolution order:
 *   1. Trivial input (≤5 words) → return as-is, no AI call.
 *   2. The labeling model (`callLabelingModel`: cloud proxy, then a direct
 *      Anthropic key).
 *   3. First 5 words of the input.
 *
 * The AI response is rejected if it looks conversational (e.g. "Sure, here's…"),
 * which falls back through the same chain.
 *
 * An agent chat's name comes from a sibling of this module,
 * `generateChatChannelName` — same transport, a prompt that names a
 * conversation rather than a task.
 */
import { callLabelingModel, looksConversational, type LabelingModelDeps } from './labelingModel.js';

const SYSTEM_PROMPT =
  'You are a labeling function. Given a task description, output a short label (max 5 words). ' +
  'IMPORTANT: Output the label in the SAME LANGUAGE as the input — do NOT translate. ' +
  'Use lowercase for languages that have letter case (English, Spanish, etc.). ' +
  'Do NOT interpret the task, do NOT respond conversationally. Just output the label.\n\n' +
  'Examples:\n' +
  'Input: "deploy the latest changes for both client and server"\n' +
  'Output: deploy client and server\n\n' +
  'Input: "fix the login page bug where users can\'t reset password"\n' +
  'Output: fix login password reset\n\n' +
  'Input: "run locally"\n' +
  'Output: run locally\n\n' +
  'Input: "로그인 페이지에서 비밀번호 재설정이 안 되는 버그를 수정해주세요"\n' +
  'Output: 로그인 비밀번호 재설정 수정';

const MAX_LABEL_WORDS = 5;
const MAX_TOKENS = 30;

/**
 * Synchronous fallback that produces a usable label without calling the AI.
 * Returns the trimmed input when it's already ≤5 words; otherwise the first
 * 5 words. Use this to seed a name immediately (e.g. so a newly-created job
 * shows in the sidebar without waiting on the AI round-trip), then call
 * `generateTitleFromDescription` in the background to refine it.
 */
export function seedTitleFromText(text: string): string {
  const trimmed = text.trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length <= MAX_LABEL_WORDS) return trimmed;
  return words.slice(0, MAX_LABEL_WORDS).join(' ');
}

/** What the labeling calls need to reach a model. Named for this module's history. */
export type TitleGenerationDeps = LabelingModelDeps;

/**
 * Generate a short label for `text`. Returns the original text when it's
 * already ≤5 words; otherwise asks Claude Haiku for a label and falls back
 * to the first 5 words on any failure.
 */
export async function generateTitleFromDescription(
  text: string,
  deps: TitleGenerationDeps,
): Promise<string> {
  const trimmed = text.trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length <= MAX_LABEL_WORDS) return trimmed;

  const aiText = await callLabelingModel(
    {
      caller: 'TitleGen',
      system: SYSTEM_PROMPT,
      user: `Input: "${trimmed}"\nOutput:`,
      maxTokens: MAX_TOKENS,
    },
    deps,
  );

  if (aiText) {
    const aiWords = aiText.split(/\s+/).filter(Boolean);
    if (looksConversational(aiText)) {
      console.warn('[TitleGen] AI response looked conversational, using fallback. Response:', aiText);
    } else if (aiWords.length <= MAX_LABEL_WORDS) {
      return aiText;
    } else {
      return aiWords.slice(0, MAX_LABEL_WORDS).join(' ');
    }
  } else {
    console.warn('[TitleGen] All AI title generation methods failed, using word-slice fallback');
  }

  return words.slice(0, MAX_LABEL_WORDS).join(' ');
}
