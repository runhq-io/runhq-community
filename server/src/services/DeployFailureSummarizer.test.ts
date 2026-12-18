import { describe, it, expect } from 'vitest';
import { ModelCallError } from './modelProvider/ModelProvider.js';
import { RecordingModel, type ModelAnswer } from './modelProvider/testing.js';
import { DeployFailureSummarizer, DEPLOY_FAILURE_SUMMARY_MAX } from './DeployFailureSummarizer.js';

function make(answer: ModelAnswer, withModel = true) {
  const model = new RecordingModel(() => answer);
  const summarizer = new DeployFailureSummarizer({ model: withModel ? model : null });
  return { summarizer, model };
}

const INPUT = { command: 'bash scripts/deploy.sh', exitCode: 1, output: 'ERROR: npm ci failed' };

describe('DeployFailureSummarizer.summarize', () => {
  it('returns the model summary, trimmed, from a forced tool call', async () => {
    const { summarizer, model } = make({ summary: '  The build failed at npm ci.  ' });
    expect(await summarizer.summarize(INPUT)).toBe('The build failed at npm ci.');
    const [sent] = model.structuredCalls();
    expect(sent).toMatchObject({ role: 'analysis', caller: 'Deploy Failure Summary', maxTokens: 512 });
    expect(sent!.tool.name).toBe('submit_deploy_failure_summary');
    expect(sent!.user).toContain('bash scripts/deploy.sh');
    expect(sent!.user).toContain('It exited 1.');
    expect(sent!.user).toContain('ERROR: npm ci failed');
  });

  it('caps an overlong summary', async () => {
    const { summarizer } = make({ summary: 'x'.repeat(2000) });
    const s = (await summarizer.summarize(INPUT))!;
    expect(s.length).toBe(DEPLOY_FAILURE_SUMMARY_MAX);
    expect(s.endsWith('…')).toBe(true);
  });

  it('sends only the tail of very long output', async () => {
    const { summarizer, model } = make({ summary: 'ok' });
    await summarizer.summarize({ ...INPUT, output: 'HEAD' + 'x'.repeat(30_000) + 'TAILMARKER' });
    const userMsg = model.calls[0]!.user;
    expect(userMsg).toContain('TAILMARKER');
    expect(userMsg).not.toContain('HEAD');
  });

  it.each<[string, ModelAnswer]>([
    ['the model call fails', new ModelCallError('Deploy Failure Summary: overloaded', 'failed', 'claude-code', { status: 500 })],
    ['the provider cannot be reached', new ModelCallError('Deploy Failure Summary: network', 'network', 'claude-code')],
    ['the summary is blank', { summary: '   ' }],
    ['the summary is not a string', { summary: 42 }],
  ])('returns null when %s', async (_label, answer) => {
    const { summarizer } = make(answer);
    expect(await summarizer.summarize(INPUT)).toBeNull();
  });

  it('makes no call without a model or without output', async () => {
    const a = make({ summary: 'x' }, false);
    expect(await a.summarizer.summarize(INPUT)).toBeNull();
    expect(a.model.calls).toHaveLength(0);
    const b = make({ summary: 'x' });
    expect(await b.summarizer.summarize({ ...INPUT, output: '  \n' })).toBeNull();
    expect(b.model.calls).toHaveLength(0);
  });
});
