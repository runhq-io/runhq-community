import { it, expect, vi } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { runHarnessCase } from './runCase.js';
import type { HarnessCase } from '../tests-harness.js';

const seed: WorkflowDefinition = { nodes: [{ id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }], edges: [] } as any;
const built: WorkflowDefinition = { nodes: [
  { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron' } },
  { id: 'c', type: 'chat', position: { x: 1, y: 0 }, data: { instructions: 'gen' } },
  { id: 'h', type: 'http', position: { x: 2, y: 0 }, data: { url: 'https://example.com/REPLACE_ME', headers: { Authorization: 'Bearer {{secret.WP_TOKEN}}' } } },
  { id: 'e', type: 'end', position: { x: 3, y: 0 }, data: {} },
], edges: [] } as any;

const theCase: HarnessCase = {
  id: 'blog', label: 'b', prompt: 'make daily blog posts',
  expectedOutcome: 'cron→chat→http(wordpress)→end referencing a {{secret.NAME}}',
  expectNodeTypes: ['trigger', 'chat'],
  askUserAnswers: ['Post to WordPress, add a WP_TOKEN secret'],
};

it('drives interaction: answers ask_user, waits for build, evaluates', async () => {
  let graph: WorkflowDefinition = seed;
  const transcript: { role: string; text: string }[] = [];
  let asked = false;
  const posted: string[] = [];
  const ports = {
    startJob: () => ({ jobId: 'job_1', channelId: 'ch_1' }),
    readTranscript: () => transcript.slice(),
    postUserMessage: (_c: string, t: string) => { posted.push(t); asked = false; },
    getJobGraph: () => graph,
    saveJobGraph: (_j: string, d: WorkflowDefinition) => { graph = d; },
    isBuilt: (d: WorkflowDefinition) => d.nodes.some(n => n.type === 'chat'),
    pendingQuestion: () => asked,
    formatTopology: (d: WorkflowDefinition) => d.nodes.map(n => n.type).join(','),
    evaluate: vi.fn(async (a: { topology: string }) => ({
      verdict: a.topology.includes('http') ? 'pass' as const : 'fail' as const,
      reasoning: 'judged',
    })),
    sleep: async () => {},
  };
  let tick = 0;
  const origRead = ports.readTranscript;
  ports.readTranscript = () => {
    tick++;
    if (tick === 1) { asked = true; transcript.push({ role: 'assistant', text: 'Which CMS? [ask_user]' }); }
    if (posted.length > 0 && graph === seed) graph = built;
    return origRead();
  };

  const result = await runHarnessCase(theCase, ports as any, { pollMs: 0, maxPolls: 10 });

  expect(posted).toEqual(['Post to WordPress, add a WP_TOKEN secret']);
  expect(result.verdict).toBe('pass');
  expect(result.structuralOk).toBe(true);
  expect(ports.evaluate).toHaveBeenCalledTimes(1);
});

it('never built within maxPolls → fail verdict, no throw', async () => {
  const ports = {
    startJob: () => ({ jobId: 'j', channelId: 'c' }),
    readTranscript: () => [], postUserMessage: () => {},
    getJobGraph: () => seed, saveJobGraph: () => {},
    isBuilt: () => false, pendingQuestion: () => false,
    formatTopology: () => 'trigger', evaluate: vi.fn(),
    sleep: async () => {},
  };
  const r = await runHarnessCase(theCase, ports as any, { pollMs: 0, maxPolls: 3 });
  expect(r.verdict).toBe('fail');
  expect(r.reasoning).toMatch(/never built|timed out/i);
  expect(ports.evaluate).not.toHaveBeenCalled();
});
