import { describe, expect, it } from 'vitest';
import { SIDE_QUESTION_COMMAND, sideQuestionOf } from './sideQuestion';
import { commandInsertion, rankCommands } from './composerCompletion';

describe('sideQuestionOf', () => {
  it('reads the question after /btw', () => {
    expect(sideQuestionOf('/btw what does this regex match?')).toBe('what does this regex match?');
  });
  it('opens empty on a bare /btw', () => {
    expect(sideQuestionOf('/btw')).toBe('');
  });
  it('is not a side question otherwise', () => {
    expect(sideQuestionOf('/btwx hi')).toBeNull();
    expect(sideQuestionOf('btw /btw hi')).toBeNull();
  });
});

describe('SIDE_QUESTION_COMMAND in the / menu', () => {
  it('ranks as a command for /bt and inserts /btw ready for the question', () => {
    const [top] = rankCommands([SIDE_QUESTION_COMMAND], 'bt');
    expect(top.command.name).toBe('btw');
    expect(top.group).toBe('command');
    expect(sideQuestionOf(commandInsertion(SIDE_QUESTION_COMMAND.name))).toBe('');
  });
});
