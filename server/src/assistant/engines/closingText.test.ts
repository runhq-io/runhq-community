import { describe, it, expect } from 'vitest';
import type { AssistantTraceEvent } from '@runhq/server-protocol';
import { ClosingText } from './closingText.js';

const read = (events: AssistantTraceEvent[]): string => {
  const closing = new ClosingText();
  for (const event of events) closing.observe(event);
  return closing.text;
};
const say = (...content: unknown[]): AssistantTraceEvent => ({ type: 'assistant', message: { id: 'm', content } });

describe('ClosingText', () => {
  it('is the text after the last tool call — text between tool calls is work, not the reply', () => {
    expect(read([
      { type: 'user', message: { content: [{ type: 'text', text: 'why?' }] } },
      say({ type: 'text', text: 'Reading the keys next.' }),
      say({ type: 'tool_use', id: 't1', name: 'Grep', input: {} }),
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'none' }] } },
      say({ type: 'thinking', thinking: 'No key.' }),
      say({ type: 'text', text: ' Stripe is not connected. ' }),
      say({ type: 'text', text: 'Add a key.' }),
      { type: 'result', subtype: 'success', result: 'Add a key.' },
    ])).toBe('Stripe is not connected.\n\nAdd a key.');
  });

  it('is empty when the turn closed on a tool call', () => {
    expect(read([say({ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} })])).toBe('');
  });
});
