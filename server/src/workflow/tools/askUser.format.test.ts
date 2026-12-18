import { describe, it, expect } from 'vitest';
import { buildAskUserMessage } from './askUser.js';

/**
 * `buildAskUserMessage` is the PURE message/metadata builder shared by both
 * ask_user transports: the design-loop `handleAskUser` (post + await) AND the
 * legacy ServerToolExecutor fallback (post + waitingForUser pause). Extracting
 * it guarantees the legacy path renders the SAME rich question UI (options →
 * choiceRequest, questions[] → questionsBatch wizard) instead of silently
 * dropping the question.
 */
describe('buildAskUserMessage', () => {
  it('formats a single question with the ❓ prefix and no metadata', () => {
    const r = buildAskUserMessage({ question: 'Where should it publish?' });
    expect('error' in r).toBe(false);
    if ('error' in r) return;
    expect(r.message).toContain('Where should it publish?');
    expect(r.message.startsWith('❓')).toBe(true);
    expect(r.metadata).toBeUndefined();
  });

  it('attaches a choiceRequest blob when options are supplied', () => {
    const r = buildAskUserMessage({ question: 'Pick one', options: ['A', 'B', 'A', ' '] });
    if ('error' in r) throw new Error(r.error);
    const cr = r.metadata?.choiceRequest as { options: string[]; allowCustom: boolean } | undefined;
    expect(cr).toBeDefined();
    expect(cr!.options).toEqual(['A', 'B']); // deduped, empties dropped
    expect(cr!.allowCustom).toBe(true);
  });

  it('builds a questionsBatch wizard blob for a structured questions[] batch', () => {
    const r = buildAskUserMessage({
      question: 'A few details:',
      questions: [
        { id: 'app', text: 'What app?' },
        { text: 'What time?', options: ['8am', '9am'] },
      ],
    });
    if ('error' in r) throw new Error(r.error);
    const qb = r.metadata?.questionsBatch as { batchId: string; questions: Array<{ id: string; text: string }> } | undefined;
    expect(qb).toBeDefined();
    expect(qb!.questions).toHaveLength(2);
    expect(qb!.questions[0].id).toBe('app');
    expect(qb!.questions[1].id).toBe('q1'); // generated
    expect(qb!.batchId.startsWith('qb_')).toBe(true);
  });

  it('returns an error for an empty question', () => {
    const r = buildAskUserMessage({ question: '   ' });
    expect('error' in r).toBe(true);
  });
});
