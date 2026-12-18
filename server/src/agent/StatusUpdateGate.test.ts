import { randomBytes } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { screenStatusUpdate, type StatusUpdateGateContext } from './StatusUpdateGate.js';
import { RecordingModel, type ModelAnswer } from '../services/modelProvider/testing.js';
import { ModelCallError, NoModelProviderError } from '../services/modelProvider/ModelProvider.js';

/** A secret the job knows, made per run: an API-key-shaped value the gate must scrub by value. */
const SECRET = `sk-test-${randomBytes(12).toString('hex')}`;

const baseCtx: Omit<StatusUpdateGateContext, 'model'> = {
  secretValues: [SECRET],
  jobId: 'job_ExampleJob000011',
  branchName: 'session/job_ExampleJob000011/ticket-e0000017',
  repoPaths: ['/home/user/projects/app/server'],
  authToken: 'wst_token',
};

/** The gate's context, screening on a model that answers `answer`. */
const screenedBy = (answer: ModelAnswer) => {
  const model = new RecordingModel(() => answer);
  return { model, ctx: { ...baseCtx, model } satisfies StatusUpdateGateContext };
};

describe('screenStatusUpdate', () => {
  it('blocks on bad charset WITHOUT calling the model', async () => {
    const { model, ctx } = screenedBy({ safe: true, reasons: [] });
    const r = await screenStatusUpdate('hi​there zero-width', ctx);
    expect(r.outcome).toBe('blocked');
    expect(model.calls).toHaveLength(0);
  });

  it('asks for a screen verdict through the forced submit_screen tool, for the person it screens for', async () => {
    const { model, ctx } = screenedBy({ safe: true, reasons: [] });
    await screenStatusUpdate('The fix is ready for review.', ctx);
    const [sent] = model.structuredCalls();
    expect(sent).toMatchObject({ role: 'screen', caller: 'Status Screen', authToken: 'wst_token' });
    expect(sent!.tool.name).toBe('submit_screen');
    expect(sent!.user).toContain('The fix is ready for review.');
  });

  it('clears safe prose and returns scrubbed text', async () => {
    const { ctx } = screenedBy({ safe: true, reasons: [] });
    const r = await screenStatusUpdate(
      `We reproduced it; the key ${SECRET} is internal but fix is ready for review.`,
      ctx,
    );
    expect(r.outcome).toBe('cleared');
    expect(r.text).toContain('[redacted]');
    expect(r.text).not.toContain(SECRET);
  });

  it('scrubs BEFORE the model sees the text', async () => {
    const { model, ctx } = screenedBy({ safe: true, reasons: [] });
    await screenStatusUpdate(`secret ${SECRET} here`, ctx);
    const seen = `${model.calls[0]!.system}\n${model.calls[0]!.user}`;
    expect(seen).not.toContain(SECRET);
    expect(seen).toContain('[redacted]');
  });

  it('blocks when the model says unsafe', async () => {
    const { ctx } = screenedBy({ safe: false, reasons: ['contains a file path'] });
    const r = await screenStatusUpdate('I edited src/foo.ts', ctx);
    expect(r.outcome).toBe('blocked');
    expect(r.reasons).toContain('contains a file path');
  });

  // Screener-unavailable (infra) is DISTINCT from a content block: the model
  // never rendered a verdict, so "rephrase" is false advice. It must not be
  // reported as `blocked` — otherwise the agent loops forever trying to reword a
  // message that a platform outage (not its content) rejected, wedging the job.
  // Delivery is still HELD in all these cases (never fails open), just signalled
  // as `unavailable` so callers surface a transient/non-content error instead.
  it('reports UNAVAILABLE (not blocked) when the provider fails upstream', async () => {
    const { ctx } = screenedBy(new ModelCallError('Status Screen: overloaded', 'failed', 'claude-code', { status: 503 }));
    const r = await screenStatusUpdate('anything safe-looking', ctx);
    expect(r.outcome).toBe('unavailable');
    expect(r.text).toBe('');
  });

  it('reports UNAVAILABLE (not blocked) when the provider cannot be reached or times out', async () => {
    for (const failure of ['network', 'timeout'] as const) {
      const { ctx } = screenedBy(new ModelCallError(`Status Screen: ${failure}`, failure, 'claude-code'));
      const r = await screenStatusUpdate('anything safe-looking', ctx);
      expect(r.outcome).toBe('unavailable');
    }
  });

  it('reports UNAVAILABLE when the model gives no usable verdict', async () => {
    const { ctx } = screenedBy(new ModelCallError('Status Screen: the model returned no result', 'failed', 'claude-code'));
    const r = await screenStatusUpdate('anything safe-looking', ctx);
    expect(r.outcome).toBe('unavailable');
  });

  it('reports UNAVAILABLE, naming the missing sign-in, when nothing on the workspace can screen', async () => {
    const { ctx } = screenedBy(new NoModelProviderError());
    const r = await screenStatusUpdate('safe prose', ctx);
    expect(r.outcome).toBe('unavailable');
    expect(r.reasons[0]).toMatch(/Sign in to Claude Code or Codex/);
  });

  it('reports UNAVAILABLE when no model is configured', async () => {
    const r = await screenStatusUpdate('safe prose', { ...baseCtx, model: null });
    expect(r.outcome).toBe('unavailable');
  });
});
