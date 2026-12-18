import { describe, it, expect } from 'vitest';
import { isTemplateTarget, isJobTarget, type WorkflowEditTarget } from './editTarget.js';

describe('WorkflowEditTarget', () => {
  it('discriminates job vs template targets', () => {
    const job: WorkflowEditTarget = { kind: 'job', jobId: 'j1', agentEntityId: 'a1', runId: 'r1', nodeId: 'n1' };
    const tpl: WorkflowEditTarget = { kind: 'template', agentEntityId: 'a1' };
    expect(isJobTarget(job)).toBe(true);
    expect(isTemplateTarget(job)).toBe(false);
    expect(isJobTarget(tpl)).toBe(false);
    expect(isTemplateTarget(tpl)).toBe(true);
  });
});
