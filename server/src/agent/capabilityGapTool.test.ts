import { describe, it, expect, vi } from 'vitest';
import { buildCapabilityGapTool } from './capabilityGapTool.js';

function makeHooks(over: Record<string, unknown> = {}) {
  return {
    chatPoster: { post: vi.fn(() => true) },
    jobId: 'job-1',
    agentId: 'agent-1',
    ...over,
  };
}

describe('buildCapabilityGapTool', () => {
  it('exposes a tool with required missing_tools + reason inputs', () => {
    const t = buildCapabilityGapTool(makeHooks() as any);
    expect(t.definition.name).toBe('report_capability_gap');
    const schema = t.definition.input_schema as unknown as { required: string[] };
    expect(schema.required).toEqual(['missing_tools', 'reason']);
  });

  it('posts a structured notice to chat listing the missing tools + reason', async () => {
    const hooks = makeHooks();
    const t = buildCapabilityGapTool(hooks as any);
    await t.handle({ missing_tools: ['WebFetch', 'WebSearch'], reason: 'need to fetch news' });

    expect(hooks.chatPoster.post).toHaveBeenCalledTimes(1);
    const args = (hooks.chatPoster.post.mock.calls[0] as unknown as [{ jobId: string; message: string }])[0];
    expect(args.jobId).toBe('job-1');
    expect(args.message).toContain('WebFetch');
    expect(args.message).toContain('WebSearch');
    expect(args.message).toContain('need to fetch news');
  });

  it('returns a success payload indicating the run is paused', async () => {
    const t = buildCapabilityGapTool(makeHooks() as any);
    const result = await t.handle({ missing_tools: ['WebFetch'], reason: 'fetch facts' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toContain('paused');
      expect(result.output).toContain('WebFetch');
    }
  });

  it('rejects empty missing_tools', async () => {
    const t = buildCapabilityGapTool(makeHooks() as any);
    const result = await t.handle({ missing_tools: [], reason: 'something' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/non-empty array/);
  });

  it('rejects missing missing_tools entirely', async () => {
    const t = buildCapabilityGapTool(makeHooks() as any);
    const result = await t.handle({ reason: 'something' });
    expect(result.success).toBe(false);
  });

  it('rejects empty reason', async () => {
    const t = buildCapabilityGapTool(makeHooks() as any);
    const result = await t.handle({ missing_tools: ['X'], reason: '   ' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('reason');
  });

  it('drops non-string entries from missing_tools defensively', async () => {
    const hooks = makeHooks();
    const t = buildCapabilityGapTool(hooks as any);
    await t.handle({ missing_tools: ['ok', 123, null, 'good'] as any, reason: 'r' });
    const args = (hooks.chatPoster.post.mock.calls[0] as unknown as [{ message: string }])[0];
    expect(args.message).toContain('ok');
    expect(args.message).toContain('good');
    expect(args.message).not.toContain('123');
  });

  it('survives without a chatPoster (returns success but no chat side-effect)', async () => {
    const t = buildCapabilityGapTool({ jobId: 'j', agentId: 'a' });
    const result = await t.handle({ missing_tools: ['X'], reason: 'r' });
    expect(result.success).toBe(true);
  });
});
