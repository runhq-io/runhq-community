/**
 * Slash commands the CLI answers itself (`/recap`, `/goal`) and the goal they
 * leave — event shapes recorded from claude 2.1.337 over stream-json.
 */
import { describe, expect, it } from 'vitest';
import { initialClaudeState, reduceClaudeEvents, type ClaudeStreamEvent } from './reducer';

/** What `/recap` sends back: a `<synthetic>` message with the command beside it, then a zero-cost result. */
const recapOutput: ClaudeStreamEvent = {
  type: 'assistant',
  local_command_source: "<local-command-stdout>The goal was creating notes.txt, and that's finished.</local-command-stdout>",
  local_command_run: { command: 'recap', args: '' },
  uuid: '8c1e',
  message: { id: 'b8bb9f09', model: '<synthetic>', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: "The goal was creating notes.txt, and that's finished." }] },
};
const zeroResult: ClaudeStreamEvent = { type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '' };

describe('a slash command’s output', () => {
  it('is a notice naming its command, not an error banner', () => {
    const state = reduceClaudeEvents([recapOutput, zeroResult]);
    expect(state.error).toBeNull();
    expect(state.turns).toEqual([{ id: 'command-8c1e', role: 'notice', command: 'recap', blocks: [{ kind: 'text', text: "The goal was creating notes.txt, and that's finished." }] }]);
  });

  it('is drawn once when replayed', () => {
    expect(reduceClaudeEvents([recapOutput, recapOutput]).turns).toHaveLength(1);
  });

  it('leaves the CLI’s own failures as errors', () => {
    const failure: ClaudeStreamEvent = { type: 'assistant', message: { id: 'x', model: '<synthetic>', content: [{ type: 'text', text: 'Prompt is too long' }] } };
    expect(reduceClaudeEvents([failure]).error).toBe('Prompt is too long');
  });

  it('does not stop a turn the command started (/goal goes straight to work)', () => {
    const goalSet: ClaudeStreamEvent = {
      type: 'assistant',
      local_command_run: { command: 'goal', args: 'tests pass' },
      message: { id: 'g1', model: '<synthetic>', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Goal set: tests pass' }] },
    };
    const state = reduceClaudeEvents([{ type: 'runhq:queued', uuid: 'u1', message: { content: '/goal tests pass' } }, goalSet]);
    expect(state.thinking).toBe(true);
    expect(state.turns.map((t) => [t.role, t.command ?? null])).toEqual([['user', null], ['notice', 'goal']]);
  });
});

describe('the goal', () => {
  const status = (goal: object, at = 1): ClaudeStreamEvent => ({ type: 'runhq:goal_status', goal, at });

  it('starts empty', () => {
    expect(initialClaudeState.goal).toBeNull();
  });

  it('follows the goal_status records the server forwards', () => {
    let state = reduceClaudeEvents([status({ met: false, sentinel: true, condition: 'tests pass' }, 100)]);
    expect(state.goal).toEqual({ condition: 'tests pass', checks: 0, lastReason: null, setAt: 100, state: 'active' });
    state = reduceClaudeEvents([status({ met: false, condition: 'tests pass', reason: '2 failing' })], state);
    expect(state.goal).toMatchObject({ checks: 1, lastReason: '2 failing', state: 'active' });
    state = reduceClaudeEvents([status({ met: true, condition: 'tests pass', reason: 'green', iterations: 2 })], state);
    expect(state.goal).toMatchObject({ checks: 2, lastReason: 'green', state: 'met' });
  });

  it('reads the SDK’s active_goal too, should a CLI send it', () => {
    const state = reduceClaudeEvents([{ type: 'active_goal', value: { condition: 'c', iterations: 4, set_at: 9, tokens_at_start: 0, last_reason: 'r' } }]);
    expect(state.goal).toEqual({ condition: 'c', checks: 4, lastReason: 'r', setAt: 9, state: 'active' });
    expect(reduceClaudeEvents([{ type: 'active_goal', value: null }], state).goal).toMatchObject({ state: 'cleared' });
  });

  it('ignores a malformed record', () => {
    expect(reduceClaudeEvents([status({ met: 'no' })]).goal).toBeNull();
  });
});
