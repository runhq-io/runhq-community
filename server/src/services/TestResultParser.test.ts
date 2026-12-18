import { describe, it, expect } from 'vitest';
import { ModelCallError } from './modelProvider/ModelProvider.js';
import { RecordingModel, type ModelAnswer } from './modelProvider/testing.js';
import { TestResultParser } from './TestResultParser.js';

function make(answer: ModelAnswer, withModel = true) {
  const model = new RecordingModel(() => answer);
  const parser = new TestResultParser({ model: withModel ? model : null });
  return { parser, model };
}

describe('TestResultParser.parse', () => {
  it('asks for the report through the forced submit_test_report tool', async () => {
    const { parser, model } = make({ summary: '1 failed', failingTests: [], parseConfidence: 'high' });
    await parser.parse({ testCommand: 'npm test', output: 'FAIL a.ts' });
    const [sent] = model.structuredCalls();
    expect(sent).toMatchObject({ role: 'analysis', caller: 'Test Failure Parse', maxTokens: 2048 });
    expect(sent!.tool.name).toBe('submit_test_report');
    expect(sent!.user).toContain('npm test');
    expect(sent!.user).toContain('exited non-zero');
    expect(sent!.user).toContain('FAIL a.ts');
  });

  it('returns a sanitized report from the forced tool call', async () => {
    const { parser } = make({
      summary: 'x'.repeat(1000),
      failingTests: Array.from({ length: 100 }, (_, i) => ({ name: `t${i}`, file: 'a.ts', error: 'boom' })),
      parseConfidence: 'weird',
    });
    const r = (await parser.parse({ testCommand: 'npm test', output: 'FAIL a.ts' }))!;
    expect(r.summary.length).toBeLessThanOrEqual(300);
    expect(r.failingTests.length).toBeLessThanOrEqual(50);
    expect(r.parseConfidence).toBe('low'); // unknown → low
  });

  it('preserves high confidence and drops nameless failing tests', async () => {
    const { parser } = make({
      summary: '2 failed',
      failingTests: [{ name: 'adds', file: 'a.ts', error: 'expected 2' }, { error: 'no name' }],
      parseConfidence: 'high',
    });
    const r = (await parser.parse({ testCommand: 'npm test', output: 'FAIL' }))!;
    expect(r.parseConfidence).toBe('high');
    expect(r.failingTests).toEqual([{ name: 'adds', file: 'a.ts', error: 'expected 2' }]);
  });

  it('tail-truncates very long output before sending', async () => {
    const { parser, model } = make({ summary: 'ok', failingTests: [], parseConfidence: 'low' });
    const big = 'HEAD' + 'x'.repeat(30_000) + 'TAILMARKER';
    await parser.parse({ testCommand: 'npm test', output: big });
    const userMsg = model.calls[0]!.user;
    expect(userMsg).toContain('TAILMARKER');
    expect(userMsg).not.toContain('HEAD');
  });

  it('tells the model a stopped run may have no failures', async () => {
    const { parser, model } = make({ summary: 'No tests had failed.', failingTests: [], parseConfidence: 'high' });
    const r = (await parser.parse({ testCommand: 'npm test', output: 'installing…', stopped: true }))!;
    const sent = model.calls[0]!;
    expect(sent.system).toContain('stopped partway');
    expect(sent.user).toContain('It was stopped partway');
    expect(sent.user).not.toContain('exited non-zero');
    expect(r.failingTests).toEqual([]);
  });

  // No analysis is not a verdict on the output: 'low' would mark it as
  // needing improvement, so an unavailable parse reports nothing at all.
  it('returns no report when the model call fails', async () => {
    const { parser } = make(new ModelCallError('Test Failure Parse: overloaded', 'failed', 'claude-code', { status: 500 }));
    const r = await parser.parse({ testCommand: 'npm test', output: 'FAIL' });
    expect(r).toBeNull();
  });

  it('returns no report when the provider cannot be reached', async () => {
    const { parser } = make(new ModelCallError('Test Failure Parse: network', 'network', 'claude-code'));
    const r = await parser.parse({ testCommand: 'npm test', output: 'FAIL' });
    expect(r).toBeNull();
  });

  it('returns no report when no model is configured (no call)', async () => {
    const { parser, model } = make({}, false);
    const r = await parser.parse({ testCommand: 'npm test', output: 'FAIL' });
    expect(model.calls).toHaveLength(0);
    expect(r).toBeNull();
  });
});
