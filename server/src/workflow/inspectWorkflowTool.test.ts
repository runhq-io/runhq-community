import { describe, it, expect, vi } from 'vitest';
import { handleInspectWorkflow } from './inspectWorkflowTool.js';

describe('handleInspectWorkflow', () => {
  it('returns full topology for a template target', async () => {
    const def = { nodes:[{id:'t',type:'trigger',data:{kind:'job-started'}}], edges:[] } as any;
    const r = await handleInspectWorkflow({}, {
      target:{kind:'template',agentEntityId:'a'} as any,
      workflowService:{ getForAgent:vi.fn().mockReturnValue({definition:def}), ensureDefaultForAgent:vi.fn().mockReturnValue({definition:def}) } as any,
    });
    expect(r.success).toBe(true);
    expect(r.output).toContain('t'); expect(r.output).toContain('job-started');
  });
  it('returns full topology for a job target', async () => {
    const def = { nodes:[{id:'g',type:'chat',data:{label:'Gen'}},{id:'e',type:'end',data:{}}], edges:[{id:'x',source:'g',target:'e'}] } as any;
    const r = await handleInspectWorkflow({}, {
      target:{kind:'job',jobId:'j'} as any,
      workflowService:{ getJobWorkflow:vi.fn().mockReturnValue({definition:def}) } as any,
    });
    expect(r.success).toBe(true);
    expect(r.output).toMatch(/x:\s*g\s*->\s*e/);
  });
  it('handles an empty/missing workflow cleanly', async () => {
    const r = await handleInspectWorkflow({}, {
      target:{kind:'template',agentEntityId:'a'} as any,
      workflowService:{ getForAgent:vi.fn().mockReturnValue(null), ensureDefaultForAgent:vi.fn().mockReturnValue(null) } as any,
    });
    expect(r.success).toBe(true);
    expect(r.output.toLowerCase()).toContain('empty');
  });
});
