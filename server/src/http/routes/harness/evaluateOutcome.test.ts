import { describe, it, expect, vi } from 'vitest';
import { evaluateOutcome } from './evaluateOutcome.js';

describe('evaluateOutcome', () => {
  it('parses a PASS verdict + reasoning from the model JSON', async () => {
    const callModel = vi.fn(async () =>
      JSON.stringify({ verdict: 'pass', reasoning: 'cron→chat→http→end, creds placeholder present' }));
    const r = await evaluateOutcome({
      expected: 'cron → chat → http(WordPress) → end',
      topology: 'Nodes:\n t [trigger] "cron"\n c [chat]\n h [http]\n e [end]',
      transcript: 'assistant: built it',
      callModel,
    });
    expect(r.verdict).toBe('pass');
    expect(r.reasoning).toMatch(/cron/);
    const [system, user] = callModel.mock.calls[0] as unknown as [string, string, number];
    expect(system).toMatch(/judge/i);
    expect(user).toContain('cron → chat → http(WordPress) → end');
    expect(user).toContain('[trigger]');
  });

  it('fenced-json / surrounding prose still parses', async () => {
    const callModel = vi.fn(async () =>
      'Here is my judgement:\n```json\n{"verdict":"fail","reasoning":"no publish node"}\n```');
    const r = await evaluateOutcome({ expected: 'x', topology: 'y', transcript: 'z', callModel });
    expect(r.verdict).toBe('fail');
    expect(r.reasoning).toBe('no publish node');
  });

  it('unparseable / null model output → error verdict, never throws', async () => {
    expect((await evaluateOutcome({ expected: 'x', topology: 'y', transcript: 'z',
      callModel: async () => 'not json at all' })).verdict).toBe('error');
    expect((await evaluateOutcome({ expected: 'x', topology: 'y', transcript: 'z',
      callModel: async () => null })).verdict).toBe('error');
  });

  it('markdown/prose prefix then JSON on RETRY → parses (one repair retry)', async () => {
    const calls: string[] = [];
    const callModel = vi.fn(async (_s: string, _u: string) => {
      calls.push('x');
      return calls.length === 1
        ? '**Assumptions**\n| Setting | Default |\n|---|---|\n| Schedule | 9am |\n(no json here)'
        : '{"verdict":"pass","reasoning":"retry gave clean json"}';
    });
    const r = await evaluateOutcome({ expected: 'x', topology: 'y', transcript: 'z', callModel });
    expect(callModel).toHaveBeenCalledTimes(2);
    expect(r.verdict).toBe('pass');
    expect(r.reasoning).toBe('retry gave clean json');
  });

  it('picks the JSON object that has a verdict even when prose contains braces', async () => {
    const callModel = vi.fn(async () =>
      'I considered {nodes} and {edges}. Final: {"verdict":"fail","reasoning":"no publish node"}');
    const r = await evaluateOutcome({ expected: 'x', topology: 'y', transcript: 'z', callModel });
    expect(r.verdict).toBe('fail');
    expect(r.reasoning).toBe('no publish node');
  });

  it('both attempts unparseable → error (still never throws)', async () => {
    const r = await evaluateOutcome({ expected: 'x', topology: 'y', transcript: 'z',
      callModel: async () => 'no json ever, just a | table |' });
    expect(r.verdict).toBe('error');
  });
});
