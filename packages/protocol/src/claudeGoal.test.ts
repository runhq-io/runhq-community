import { describe, expect, it } from 'vitest';
import {
  claudeGoalFromActiveGoal,
  claudeGoalStatusRecord,
  foldClaudeGoalStatus,
  isClaudeGoalCommandOutput,
  type ClaudeGoal,
  type ClaudeGoalStatusRecord,
} from './claudeGoal';

const cond = 'the file banana.txt exists';
const fold = (records: ClaudeGoalStatusRecord[]): ClaudeGoal | null =>
  records.reduce<ClaudeGoal | null>((g, r) => foldClaudeGoalStatus(g, r, 1000), null);

// The records claude 2.1.337 filed for a goal set, checked twice and cleared.
describe('foldClaudeGoalStatus', () => {
  it('sets a goal from its sentinel', () => {
    expect(fold([{ met: false, sentinel: true, condition: cond }])).toEqual({ condition: cond, checks: 0, lastReason: null, setAt: 1000, state: 'active' });
  });

  it('counts unmet checks and keeps the latest reason', () => {
    const goal = fold([
      { met: false, sentinel: true, condition: cond },
      { met: false, condition: cond, reason: 'no file yet' },
      { met: false, condition: cond, reason: 'still no file' },
    ]);
    expect(goal).toMatchObject({ checks: 2, lastReason: 'still no file', state: 'active' });
  });

  it('ends met with the CLI’s count', () => {
    const goal = fold([
      { met: false, sentinel: true, condition: cond },
      { met: true, condition: cond, reason: 'ls shows it', iterations: 1 },
    ]);
    expect(goal).toMatchObject({ state: 'met', checks: 1, lastReason: 'ls shows it' });
  });

  it('ends cleared on the clearing sentinel, keeping what the checks said', () => {
    const goal = fold([
      { met: false, sentinel: true, condition: cond },
      { met: false, condition: cond, reason: 'no' },
      { met: true, sentinel: true, condition: cond },
    ]);
    expect(goal).toMatchObject({ state: 'cleared', checks: 1, lastReason: 'no' });
  });

  it('ends failed when judged impossible', () => {
    expect(fold([{ met: false, sentinel: true, condition: cond }, { met: false, failed: true, condition: cond, reason: 'cannot' }]))
      .toMatchObject({ state: 'failed', lastReason: 'cannot' });
  });

  it('starts a new goal over an old one', () => {
    const goal = fold([
      { met: false, sentinel: true, condition: 'old' },
      { met: false, condition: 'old', reason: 'r' },
      { met: false, sentinel: true, condition: cond },
    ]);
    expect(goal).toMatchObject({ condition: cond, checks: 0, state: 'active' });
  });

  it('picks a goal up from a check when the history no longer holds its start', () => {
    expect(fold([{ met: false, condition: cond, reason: 'r' }])).toMatchObject({ condition: cond, checks: 1, setAt: null, state: 'active' });
  });
});

describe('claudeGoalStatusRecord', () => {
  it('reads the attachment as filed and drops the rest', () => {
    expect(claudeGoalStatusRecord({ type: 'goal_status', met: true, condition: cond, reason: 'ok', iterations: 2, durationMs: 5, tokens: 9 }))
      .toEqual({ met: true, condition: cond, reason: 'ok', iterations: 2 });
  });
  it('refuses what is not one', () => {
    expect(claudeGoalStatusRecord({ met: 'yes', condition: cond })).toBeNull();
    expect(claudeGoalStatusRecord({ met: true })).toBeNull();
    expect(claudeGoalStatusRecord(null)).toBeNull();
  });
});

describe('claudeGoalFromActiveGoal', () => {
  it('reads the SDK event value', () => {
    expect(claudeGoalFromActiveGoal(null, { condition: cond, iterations: 3, set_at: 5, tokens_at_start: 0, last_reason: 'r' }))
      .toEqual({ condition: cond, checks: 3, lastReason: 'r', setAt: 5, state: 'active' });
  });
  it('null ends a running goal', () => {
    const running: ClaudeGoal = { condition: cond, checks: 1, lastReason: null, setAt: null, state: 'active' };
    expect(claudeGoalFromActiveGoal(running, null)).toMatchObject({ state: 'cleared' });
    expect(claudeGoalFromActiveGoal(null, null)).toBeNull();
  });
});

describe('isClaudeGoalCommandOutput', () => {
  it('recognises the CLI’s /goal output by its command, not its words', () => {
    expect(isClaudeGoalCommandOutput({ type: 'assistant', local_command_run: { command: 'goal', args: 'clear' } })).toBe(true);
    expect(isClaudeGoalCommandOutput({ type: 'assistant', local_command_run: { command: 'recap', args: '' } })).toBe(false);
    expect(isClaudeGoalCommandOutput({ type: 'assistant' })).toBe(false);
  });
});
