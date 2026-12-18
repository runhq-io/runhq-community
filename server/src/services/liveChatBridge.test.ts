import { describe, it, expect } from 'vitest';
import { jobHasChatMessageTrigger } from './liveChatBridge.js';

describe('jobHasChatMessageTrigger', () => {
  const svc = (nodes: Array<{ type: string; data: unknown }>) => ({ forkForJob: () => ({ definition: { nodes } }) });

  it('true when the graph has a chat-message trigger', () => {
    expect(jobHasChatMessageTrigger(svc([{ type: 'trigger', data: { kind: 'chat-message' } }]), 'j', null)).toBe(true);
  });

  it('false for a widget-message trigger (legacy) or no trigger', () => {
    expect(jobHasChatMessageTrigger(svc([{ type: 'trigger', data: { kind: 'widget-message' } }]), 'j', null)).toBe(false);
    expect(jobHasChatMessageTrigger(svc([{ type: 'terminal', data: {} }]), 'j', null)).toBe(false);
  });

  it('false (no throw) when forkForJob throws', () => {
    const throwing = { forkForJob: () => { throw new Error('no such job'); } };
    expect(jobHasChatMessageTrigger(throwing, 'j', null)).toBe(false);
  });
});
