// @vitest-environment jsdom
/**
 * A chat turn's trace, rendered from the CLI's own stream-json events —
 * the same reducer and turn renderer as the job "Formatted" view.
 */
import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { AssistantTraceEvent } from '@runhq/server-protocol';
import enChannels from '../../../../packages/ui/src/i18n/locales/en/channels.json';
import { AgentTurnTrace } from './AgentTurnTrace';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const raw = (enChannels as Record<string, string>)[key];
      if (raw === undefined) throw new Error(`Missing i18n key in en/channels.json: ${key}`);
      return raw;
    },
  }),
}));

afterEach(() => cleanup());

/** A turn as claude --output-format stream-json emits it: one assistant event per block, one message id. */
const sample: AssistantTraceEvent[] = [
  { type: 'system', subtype: 'init', session_id: 's1', model: 'claude', cwd: '/proj' },
  { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'why is billing red?' }] } },
  { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'thinking', thinking: 'Check the readiness of every module first.' }] } },
  { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/billing.ts' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'export const stripe = null;' }] } },
  { type: 'assistant', message: { id: 'msg_2', content: [{ type: 'text', text: 'Stripe is **not connected** yet.' }] } },
  { type: 'result', subtype: 'success' },
];

describe('AgentTurnTrace', () => {
  it('renders nothing for an empty trace', () => {
    const { container } = render(<AgentTurnTrace events={[]} live={false} />);
    expect(container.innerHTML).toBe('');
  });

  it('draws the reasoning (muted), the tool call with its result, and the text — not the user turn', () => {
    render(<AgentTurnTrace events={sample} live={false} />);
    const trace = screen.getByTestId('agent-turn-trace');
    // Thinking: shown here, unlike the viewport.
    expect(screen.getByTestId('claude-thinking').textContent).toBe('Check the readiness of every module first.');
    // The tool line — the viewport's quiet line, verb + subject.
    expect(trace.textContent).toContain('Read');
    expect(trace.textContent).toContain('src/billing.ts');
    // The text block, through markdown.
    expect(screen.getByText('not connected').tagName).toBe('STRONG');
    // The person's message is the room's to show.
    expect(trace.textContent).not.toContain('why is billing red?');
    expect(screen.queryByTestId('agent-turn-trace-working')).toBeNull();
  });

  it('closes a live trace with a working row', () => {
    render(<AgentTurnTrace events={sample.slice(0, 4)} live />);
    expect(screen.getByTestId('agent-turn-trace-working').textContent).toContain('Working');
  });
});
