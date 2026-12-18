import { describe, it, expect } from 'vitest';
import { AGENT_CHAT_FEATURES, AGENT_CHAT_NAME_MAX, agentChatNameFromText, agentChatNameHoldsAllOf, agentChatNameWords, isAgentChatRoom, parseAssistantCommand } from './assistantCommand.js';

describe('parseAssistantCommand', () => {
  it('parses /agent and /a with an instruction', () => {
    expect(parseAssistantCommand('/agent create a task for the login bug')).toEqual({ instruction: 'create a task for the login bug' });
    expect(parseAssistantCommand('/a deploy staging')).toEqual({ instruction: 'deploy staging' });
  });

  it('accepts a bare keyword (assess the room)', () => {
    expect(parseAssistantCommand('/agent')).toEqual({ instruction: '' });
    expect(parseAssistantCommand('  /a  ')).toEqual({ instruction: '' });
  });

  it('is case-insensitive and keeps newlines in the instruction', () => {
    expect(parseAssistantCommand('/Agent do this\nand that')).toEqual({ instruction: 'do this\nand that' });
  });

  it('rejects other slash words and plain text', () => {
    expect(parseAssistantCommand('/agents list')).toBeNull();
    expect(parseAssistantCommand('/ask something')).toBeNull();
    expect(parseAssistantCommand('/agentx')).toBeNull();
    expect(parseAssistantCommand('agent: hello')).toBeNull();
    expect(parseAssistantCommand('hello /agent')).toBeNull();
  });
});

describe('agentChatNameFromText', () => {
  it('takes the first words, hyphenated, cut at a word boundary within the channel-name limit', () => {
    expect(agentChatNameFromText('How do I add users to this project?')).toBe('how-do-i-add-users-to-this');
    expect(agentChatNameFromText('Set up GitHub, then deploy staging when the tests pass')).toBe('set-up-github-then-deploy');
    expect(agentChatNameFromText('Set up GitHub, then deploy staging')!.length).toBeLessThanOrEqual(AGENT_CHAT_NAME_MAX);
  });

  it('keeps only what a channel name may hold, and yields null when nothing survives', () => {
    expect(agentChatNameFromText('Deploy v2 -- now!')).toBe('deploy-v2-now');
    expect(agentChatNameFromText('배포 상태 알려줘')).toBeNull();
    expect(agentChatNameFromText('???')).toBeNull();
    expect(agentChatNameFromText('   ')).toBeNull();
    expect(agentChatNameFromText('a'.repeat(60))).toBe('a'.repeat(AGENT_CHAT_NAME_MAX));
  });

  it('reduces a generated name the same way it reduces a message', () => {
    expect(agentChatNameFromText('Missing SDK Activity Logging')).toBe('missing-sdk-activity-logging');
    expect(agentChatNameFromText('"deploy-status"')).toBe('deploy-status');
  });
});

describe('agentChatNameWords', () => {
  it('keeps only the words a channel name can hold', () => {
    expect(agentChatNameWords('Deploy v2 -- now!')).toEqual(['deploy', 'v2', 'now']);
    expect(agentChatNameWords('배포 상태 알려줘')).toEqual([]);
  });
});

describe('agentChatNameHoldsAllOf', () => {
  it('is true only when the whole message fits a channel name — nothing left to name', () => {
    expect(agentChatNameHoldsAllOf('Deploy staging now')).toBe(true);
    expect(agentChatNameHoldsAllOf('How do I add users to this project?')).toBe(false);
    // Exactly the limit fits; one character more does not.
    expect(agentChatNameHoldsAllOf('a'.repeat(AGENT_CHAT_NAME_MAX))).toBe(true);
    expect(agentChatNameHoldsAllOf('a'.repeat(AGENT_CHAT_NAME_MAX + 1))).toBe(false);
  });

  it('is false for a message a channel name cannot hold at all — worth naming, not numbering', () => {
    expect(agentChatNameHoldsAllOf('배포 상태 알려줘')).toBe(false);
    expect(agentChatNameHoldsAllOf('???')).toBe(false);
  });
});

describe('isAgentChatRoom', () => {
  it('is the `assistant` feature and nothing else', () => {
    expect(isAgentChatRoom({ enabledFeatures: [...AGENT_CHAT_FEATURES] })).toBe(true);
    expect(isAgentChatRoom({ enabledFeatures: ['chat', 'agents'] })).toBe(false);
    expect(isAgentChatRoom({ enabledFeatures: null })).toBe(false);
  });
});
