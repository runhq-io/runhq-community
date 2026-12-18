/**
 * The metered Claude API engine is no longer the default, but it is still the
 * fallback a deployment can select (RUNHQ_AUDIT_ENGINE=api). Keeping it under
 * test is the difference between "kept for later" and "quietly rotted".
 */
import { describe, it, expect } from 'vitest';
import { ApiAuditEngine } from './ApiAuditEngine.js';
import { AUDIT_TOOL } from './auditEngine.js';
import { RecordingModel } from '../modelProvider/testing.js';
import { ModelCallError, NoModelProviderError } from '../modelProvider/ModelProvider.js';

const PR = {
  number: 7, title: 'Add thing', state: 'open' as const, isDraft: false,
  author: 'dev', headRef: 'feat/x', baseRef: 'main', url: 'u',
};

function makeEngine(over: Record<string, unknown> = {}) {
  const model = new RecordingModel(() => ({ verdict: 'pass', summary: 'LGTM', issues: [] }));
  const engine = new ApiAuditEngine({ model, ...over });
  return { engine, model };
}

describe('ApiAuditEngine', () => {
  it('asks for the verdict through the forced submit_audit tool, on its own model', async () => {
    const { engine, model } = makeEngine();
    const out = await engine.run({ projectId: 'p1', pr: PR, patch: 'diff --git a/x b/x' });

    expect(out).toEqual({ verdict: 'pass', summary: 'LGTM', issues: [] });
    const [sent] = model.structuredCalls();
    // A forced tool is what makes the verdict validated JSON rather than prose.
    expect(sent!.tool).toBe(AUDIT_TOOL);
    expect(sent!.tool.name).toBe('submit_audit');
    expect(sent).toMatchObject({ role: 'analysis', caller: 'PR Audit', model: 'claude-sonnet-5-5', maxTokens: 4096 });
    expect(sent!.user).toContain('diff --git a/x b/x');
  });

  it('records the model it reviewed with', () => {
    expect(makeEngine().engine.model).toBe('claude-sonnet-5-5');
  });

  it('normalizes a sloppy tool payload', async () => {
    const { engine, model } = makeEngine();
    model.answerNext({
      verdict: 'fail',
      summary: 'Problems',
      issues: [{ severity: 'bogus', title: 'a', detail: 'd', line: 0 }],
    });
    const out = await engine.run({ projectId: 'p1', pr: PR, patch: '' });
    expect(out.issues[0].severity).toBe('minor');
    expect(out.issues[0].line).toBeNull();
  });

  it("throws on a refused call, carrying the provider's own words", async () => {
    const { engine, model } = makeEngine();
    model.answerNext(new ModelCallError('HTTP 402 no credits', 'billing', 'runhq-hosted', { status: 402 }));
    await expect(engine.run({ projectId: 'p1', pr: PR, patch: '' })).rejects.toThrow('Audit model call failed: HTTP 402 no credits');
  });

  it('throws when the model answered without calling the tool', async () => {
    const { engine, model } = makeEngine();
    model.answerNext(new ModelCallError('PR Audit: the model returned no result', 'failed', 'claude-code'));
    await expect(engine.run({ projectId: 'p1', pr: PR, patch: '' })).rejects.toThrow(/Audit model call failed: .*no result/);
  });

  it('passes the missing sign-in through as it is, so the audit records what fixes it', async () => {
    const { engine, model } = makeEngine();
    model.answerNext(new NoModelProviderError());
    await expect(engine.run({ projectId: 'p1', pr: PR, patch: '' })).rejects.toBeInstanceOf(NoModelProviderError);
  });

  it('refuses up front when no model is configured', () => {
    const { engine } = makeEngine({ model: null });
    expect(() => engine.assertAvailable()).toThrow(/no AI is configured/);
  });
});
