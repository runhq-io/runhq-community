import { describe, it, expect } from 'vitest';
import { reduceClaudeEvents, initialClaudeState } from './reducer';

// The CLI's `prompt_suggestion` (initialize `promptSuggestions: true`) arrives
// after the turn's `result` — the shape it emits on 2.1.331.
const suggestion = (text: string) => ({ type: 'prompt_suggestion', suggestion: text, uuid: 'u1', session_id: 's1' });
const finishedTurn = [
  { type: 'user', uuid: 'q1', isReplay: true, message: { role: 'user', content: 'add greet()' } },
  { type: 'assistant', message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Added greet().' }] } },
  { type: 'result', subtype: 'success', is_error: false },
];

describe('claude reducer — the suggested next prompt', () => {
  it('starts with none', () => {
    expect(initialClaudeState.suggestion).toBeNull();
  });

  it('offers what the CLI suggests once the turn is over', () => {
    const s = reduceClaudeEvents([...finishedTurn, suggestion('  run the tests ')]);
    expect(s.suggestion).toBe('run the tests');
  });

  it('drops it the moment the next message is sent', () => {
    const s = reduceClaudeEvents([
      ...finishedTurn,
      suggestion('run the tests'),
      { type: 'runhq:queued', uuid: 'q2', message: { role: 'user', content: [{ type: 'text', text: 'run the tests' }] } },
    ]);
    expect(s.thinking).toBe(true);
    expect(s.suggestion).toBeNull();
  });

  it('drops it when the CLI starts a turn on its own (a background task finishing)', () => {
    const s = reduceClaudeEvents([
      ...finishedTurn,
      suggestion('run the tests'),
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'The build' } } },
    ]);
    expect(s.suggestion).toBeNull();
  });

  it('ignores one that lands after a new turn already started', () => {
    const s = reduceClaudeEvents([
      ...finishedTurn,
      { type: 'runhq:queued', uuid: 'q2', message: { role: 'user', content: [{ type: 'text', text: 'and docs' }] } },
      suggestion('run the tests'),
    ]);
    expect(s.suggestion).toBeNull();
  });

  it('drops it when the process exits', () => {
    const s = reduceClaudeEvents([...finishedTurn, suggestion('run the tests'), { type: 'runhq:exited', code: 0 }]);
    expect(s.suggestion).toBeNull();
  });

  it('ignores an empty one', () => {
    const s = reduceClaudeEvents([...finishedTurn, suggestion('   ')]);
    expect(s.suggestion).toBeNull();
  });

  it('never offers one on a mirror, which cannot send', () => {
    const s = reduceClaudeEvents([{ type: 'runhq:session', kind: 'mirror' }, ...finishedTurn, suggestion('run the tests')]);
    expect(s.suggestion).toBeNull();
  });

  it('a replay that ends on a suggestion restores it; one that goes on past it does not', () => {
    expect(reduceClaudeEvents([...finishedTurn, suggestion('run the tests'), { type: 'runhq:history', trimmed: false }]).suggestion).toBe('run the tests');
    expect(reduceClaudeEvents([
      ...finishedTurn,
      suggestion('run the tests'),
      ...finishedTurn.map((e) => (e.type === 'user' ? { ...e, uuid: 'q9' } : e.type === 'assistant' ? { ...e, message: { ...e.message, id: 'm9' } } : e)),
    ]).suggestion).toBeNull();
  });
});
