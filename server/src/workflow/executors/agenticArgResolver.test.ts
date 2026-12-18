import { describe, it, expect } from 'vitest';
import { buildAgenticArgResolver } from './agenticBase.js';
import type { ExecutionContext } from './base.js';

function exec(over: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    runId: 'r', jobId: 'j', agentId: 'a',
    ctx: {}, signal: new AbortController().signal,
    emit: () => {}, getOutgoingEdges: () => [],
    ...over,
  } as ExecutionContext;
}

describe('buildAgenticArgResolver', () => {
  it('resolves {{secret.NAME}} to the real value', () => {
    const r = buildAgenticArgResolver(exec({ secrets: { WP_URL: 'https://live.example' } }));
    expect(r.str('{{secret.WP_URL}}/wp-json')).toBe('https://live.example/wp-json');
  });

  it('resolves {{nodeId.field}} from ctx', () => {
    const r = buildAgenticArgResolver(exec({ ctx: { wnode_x: { title: 'Hello' } } }));
    expect(r.str('Title: {{wnode_x.title}}')).toBe('Title: Hello');
  });

  it('deep-resolves placeholders in a nested JSON body, preserving structure', () => {
    const r = buildAgenticArgResolver(exec({
      ctx: { wnode_x: { title: 'T', content: 'C' } },
      secrets: { K: 'v' },
    }));
    expect(r.deep({ title: '{{wnode_x.title}}', body: '{{wnode_x.content}}', auth: '{{secret.K}}', status: 'publish' }))
      .toEqual({ title: 'T', body: 'C', auth: 'v', status: 'publish' });
  });

  it('throws UnresolvedReferenceError on an unknown ref', () => {
    const r = buildAgenticArgResolver(exec({ ctx: {} }));
    expect(() => r.str('{{wnode_typo.x}}')).toThrow(/unresolved reference/i);
  });

  it('leaves a plain string with no placeholders unchanged', () => {
    const r = buildAgenticArgResolver(exec());
    expect(r.str('https://example.com/api')).toBe('https://example.com/api');
  });
});
