/**
 * REPRODUCTION TEST: Test for duplicate message bug
 *
 * This test simulates the exact scenario that causes duplicates:
 * 1. Server sends thinking event
 * 2. Server sends response event with SAME content
 * 3. Both events should NOT create duplicate messages
 */
import { describe, it, expect, beforeEach } from 'vitest';

// Simulate the dedup logic from agentStore
const recentMessageIds = new Set<string>();
const conversations = new Map<string, Array<{ role: string; content: string; isThinking?: boolean }>>();

function generateMessageId(agentId: string, role: string, content: string): string {
  const contentPreview = content.slice(0, 100);
  return `${agentId}:${role}:${contentPreview}`;
}

// Simulate onThinking handler (AFTER FIX - uses 'assistant' role for dedup)
function handleThinking(agentId: string, text: string): boolean {
  const content = text || '';
  const messageId = generateMessageId(agentId, 'assistant', content);  // Using 'assistant' not 'assistant-thinking'

  if (recentMessageIds.has(messageId)) {
    console.log('[DEDUP HIT] Skipping duplicate thinking');
    return false;
  }

  recentMessageIds.add(messageId);
  const conv = conversations.get(agentId) || [];
  conv.push({ role: 'assistant', content, isThinking: true });
  conversations.set(agentId, conv);
  console.log('[ADD] Thinking message');
  return true;
}

// Simulate onResponse handler
function handleResponse(agentId: string, text: string): boolean {
  const content = text || '';
  const messageId = generateMessageId(agentId, 'assistant', content);

  if (recentMessageIds.has(messageId)) {
    console.log('[DEDUP HIT] Skipping duplicate response');
    return false;
  }

  recentMessageIds.add(messageId);
  const conv = conversations.get(agentId) || [];
  conv.push({ role: 'assistant', content });
  conversations.set(agentId, conv);
  console.log('[ADD] Response message');
  return true;
}

// Simulate onToolStart handler (WITH DEDUP FIX!)
function handleToolStart(agentId: string, toolName: string): boolean {
  // FIX: Use tool:toolName as dedup key
  const messageId = generateMessageId(agentId, 'tool', toolName);

  if (recentMessageIds.has(messageId)) {
    console.log('[DEDUP HIT] Skipping duplicate tool:', toolName);
    return false;
  }

  recentMessageIds.add(messageId);
  const conv = conversations.get(agentId) || [];
  conv.push({ role: 'assistant', content: '', isThinking: false }); // Tool message
  conversations.set(agentId, conv);
  console.log('[ADD] Tool message:', toolName);
  return true;
}

describe('Duplicate Message Bug Reproduction', () => {
  beforeEach(() => {
    recentMessageIds.clear();
    conversations.clear();
  });

  it('should NOT create duplicate when thinking + response have same content', () => {
    const agentId = 'agent_123';
    const text = 'Let me type in the terminal:';

    console.log('\n=== TEST: Same content via thinking + response ===');

    // Server emits thinking
    handleThinking(agentId, text);

    // Server emits response with SAME text
    handleResponse(agentId, text);

    const conv = conversations.get(agentId) || [];
    console.log(`Result: ${conv.length} message(s)`);

    // AFTER FIX: Should only have 1 message
    expect(conv.length).toBe(1);
  });

  it('should NOT create duplicate tool messages (FIX APPLIED)', () => {
    const agentId = 'agent_456';

    console.log('\n=== TEST: Same tool called twice ===');

    // Server emits toolStart twice for same tool (e.g., during retry)
    handleToolStart(agentId, 'terminal_run');
    handleToolStart(agentId, 'terminal_run');

    const conv = conversations.get(agentId) || [];
    console.log(`Result: ${conv.length} message(s)`);

    // FIX: Now dedup catches duplicate tool messages = 1 message
    expect(conv.length).toBe(1);
  });

  it('should handle multiple loop iterations with same thinking text', () => {
    const agentId = 'agent_789';
    const text = 'Let me try again:';

    console.log('\n=== TEST: Same thinking text 4 times (retry scenario) ===');

    // Server emits same thinking text 4 times (Claude retrying)
    handleThinking(agentId, text);
    handleThinking(agentId, text);
    handleThinking(agentId, text);
    handleThinking(agentId, text);

    const conv = conversations.get(agentId) || [];
    console.log(`Result: ${conv.length} message(s)`);

    // Should only have 1 message (dedup should catch all duplicates)
    expect(conv.length).toBe(1);
  });
});
