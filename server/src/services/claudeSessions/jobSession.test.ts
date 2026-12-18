import { describe, it, expect } from 'vitest';
import { isJobCoderConversation, jobClaudeSessionId, jobCoderChatSession, uuidV5 } from './jobSession.js';
import { isValidSessionId } from './transcriptPaths.js';

describe('jobClaudeSessionId', () => {
  it('is a valid v5 UUID, stable for a task, distinct across tasks', () => {
    const a = jobClaudeSessionId('0e000027-0000-4000-8000-000000000000');
    expect(isValidSessionId(a)).toBe(true);
    expect(a[14]).toBe('5');
    expect(['8', '9', 'a', 'b']).toContain(a[19]);
    expect(jobClaudeSessionId('0e000027-0000-4000-8000-000000000000')).toBe(a);
    expect(jobClaudeSessionId('other')).not.toBe(a);
  });

  it('matches the RFC 4122 v5 reference vector', () => {
    // uuid5(NAMESPACE_DNS, "www.example.com") from RFC 4122 / Python's uuid module.
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
  });
});

describe('jobCoderChatSession', () => {
  const job = { id: 'job_1', todoId: 'task-1', channelId: 'chan-1', coderLaunchMode: 'chat' as const };
  const session = (over: Partial<{ id: string; claudeSessionId: string; kind: 'process' | 'mirror'; exited: boolean }>) => ({
    id: 'claude-1', claudeSessionId: jobClaudeSessionId('task-1'), kind: 'process' as const, exited: false, ...over,
  });

  it('is the live process attached to the conversation the job\'s coder was launched under', () => {
    expect(jobCoderChatSession(job, [session({ id: 'other', claudeSessionId: 'x' }), session({})])?.id).toBe('claude-1');
  });

  // Regression: a job launched in a terminal had its conversation
  // then moved into a chat process. Missing it hid that process's subagents
  // from the job monitor, and the job sat on a guessed needs_help.
  const terminalJob = { ...job, coderLaunchMode: 'terminal' as const };
  it('is the process holding the conversation of a terminal-launched job too — the coder moved into the chat', () => {
    expect(jobCoderChatSession(terminalJob, [session({})])?.id).toBe('claude-1');
  });

  it('is nothing for a terminal-launched job whose conversation only has a mirror', () => {
    expect(jobCoderChatSession(terminalJob, [session({ kind: 'mirror' })])).toBeNull();
  });

  it('is nothing once the process has exited, or when the chat is only a mirror of a terminal', () => {
    expect(jobCoderChatSession(job, [session({ exited: true })])).toBeNull();
    expect(jobCoderChatSession(job, [session({ kind: 'mirror' })])).toBeNull();
  });

  it('falls back to the job id for a job with no ticket, as the launch does', () => {
    const untethered = { ...job, todoId: null };
    expect(jobCoderChatSession(untethered, [session({ claudeSessionId: jobClaudeSessionId('job_1') })])?.id).toBe('claude-1');
  });
});

describe('isJobCoderConversation', () => {
  // The exit handler needs the relationship after the process is gone.
  it('recognises the conversation whether or not a process is still attached', () => {
    const job = { id: 'job_1', todoId: 'task-1', coderLaunchMode: 'chat' as const };
    expect(isJobCoderConversation(job, { claudeSessionId: jobClaudeSessionId('task-1') })).toBe(true);
    expect(isJobCoderConversation(job, { claudeSessionId: 'other' })).toBe(false);
    expect(isJobCoderConversation({ ...job, coderLaunchMode: 'terminal' }, { claudeSessionId: jobClaudeSessionId('task-1') })).toBe(false);
  });
});
