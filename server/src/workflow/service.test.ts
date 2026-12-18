import { describe, it, expect, beforeEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, agentWorkflows, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService, WorkflowValidationError } from './service.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { getTemplate } from './templates.js';
import { switchCoderInDefinition } from './switchJobCoder.js';
import { coderNodesOf, workflowCoderKind } from './coderNodes.js';

let svc: WorkflowService;
let agentId: string;
let jobId: string;

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  svc = new WorkflowService(getDb());
  // Seed parent rows for FK constraints
  const db = getDb();
  agentId = ids.agentEntity();
  jobId = ids.job();
  db.insert(agentEntities).values({
    id: agentId,
    serverId: 'srv_test',
    name: 'test',
    sortOrder: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as any).run();
  db.insert(jobs).values({
    id: jobId,
    serverId: 'srv_test',
    projectId: 'proj_test',
    agentId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as any).run();
});

const validDef: WorkflowDefinition = {
  nodes: [
    { id: 't', type: 'trigger',  position: { x: 0, y: 0 },   data: { kind: 'job-started' } },
    { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo hello' } },
  ],
  edges: [{ id: 'e1', source: 't', target: 'a' }],
};

describe('WorkflowService.validate', () => {
  it('accepts a valid definition', () => {
    expect(() => svc.validate(validDef)).not.toThrow();
  });

  it('rejects schema violations (max nodes)', () => {
    const def: WorkflowDefinition = {
      nodes: Array.from({ length: 31 }, (_, i) => ({
        id: `n${i}`, type: 'terminal' as const, position: { x: 0, y: 0 }, data: { command: 'echo' },
      })),
      edges: [],
    };
    expect(() => svc.validate(def)).toThrow();
  });

  describe('cycles (SCC-escape rule)', () => {
    function mkEdge(id: string, source: string, target: string, description?: string) {
      return {
        id, source, target,
        data: description !== undefined ? { description } : undefined,
      };
    }

    it('rejects an inescapable self-loop', () => {
      // tm → tm with no exit edge — every traversal stays at tm forever.
      const def = {
        nodes: [
          { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: 'loop' } },
        ],
        edges: [
          mkEdge('e0', 't',  'tm'),
          mkEdge('e1', 'tm', 'tm', 'loop back'),
        ],
      } as any;
      expect(() => svc.validate(def)).toThrow(/inescapable cycle/i);
    });

    it('rejects an inescapable two-node cycle', () => {
      // terminal and http cross-connect with no exit.
      const def = {
        nodes: [
          { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'tm',  type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: 'go' } },
          { id: 'ht',  type: 'http',     position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://example.com', instructions: 'fetch' } },
        ],
        edges: [
          mkEdge('e0', 't',  'tm'),
          mkEdge('e1', 'tm', 'ht', 'go http'),
          mkEdge('e2', 'ht', 'tm', 'go terminal'),
        ],
      } as any;
      expect(() => svc.validate(def)).toThrow(/inescapable cycle/i);
    });

    it('accepts a cycle with an escape edge to an end node', () => {
      // terminal ↔ http loop that can break out via a terminal branch to end.
      const def = {
        nodes: [
          { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'tm',  type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: 'pick' } },
          { id: 'ht',  type: 'http',     position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://example.com' } },
          { id: 'end', type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Success' } },
        ],
        edges: [
          mkEdge('e0', 't',   'tm'),
          mkEdge('e1', 'tm',  'ht',  'retry'),
          mkEdge('e2', 'tm',  'end', 'done'),
          mkEdge('e3', 'ht',  'tm'),
        ],
      } as any;
      expect(() => svc.validate(def)).not.toThrow();
    });

    it('accepts an acyclic graph', () => {
      const def = {
        nodes: [
          { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo a' } },
          { id: 'ht', type: 'http',     position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://example.com' } },
        ],
        edges: [
          mkEdge('e0', 't',  'tm'),
          mkEdge('e1', 'tm', 'ht'),
        ],
      } as any;
      expect(() => svc.validate(def)).not.toThrow();
    });
  });

  describe('end nodes', () => {
    it('accepts an end node with zero outgoing edges', () => {
      const def = {
        nodes: [
          { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'e', type: 'end',     position: { x: 0, y: 0 }, data: { label: 'Done' } },
        ],
        edges: [{ id: 'e0', source: 't', target: 'e' }],
      } as any;
      expect(() => svc.validate(def)).not.toThrow();
    });

    it('rejects an end node with outgoing edges', () => {
      const def = {
        nodes: [
          { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'e',  type: 'end',      position: { x: 0, y: 0 }, data: {} },
          { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
        ],
        edges: [
          { id: 'e0', source: 't', target: 'e'  },
          { id: 'e1', source: 'e', target: 'tm' },
        ],
      } as any;
      expect(() => svc.validate(def)).toThrow(/end node.*zero outgoing/i);
    });

    it('accepts multiple end nodes (one per outcome branch)', () => {
      const def = {
        nodes: [
          { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'tm',  type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: 'pick' } },
          { id: 'ok',  type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Success' } },
          { id: 'err', type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Failed' } },
        ],
        edges: [
          { id: 'e0', source: 't',  target: 'tm' },
          { id: 'e1', source: 'tm', target: 'ok',  data: { description: 'pass' } },
          { id: 'e2', source: 'tm', target: 'err', data: { description: 'fail' } },
        ],
      } as any;
      expect(() => svc.validate(def)).not.toThrow();
    });
  });

  describe('multi-edge non-router sources', () => {
    function mkEdge(id: string, source: string, target: string, description?: string) {
      return {
        id, source, target,
        data: description !== undefined ? { description } : undefined,
      };
    }

    it('accepts a terminal with two outgoing edges, both described', () => {
      const def = {
        nodes: [
          { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: 'pick' } },
          { id: 'b',  type: 'end',      position: { x: 0, y: 0 }, data: { label: 'B' } },
          { id: 'c',  type: 'end',      position: { x: 0, y: 0 }, data: { label: 'C' } },
        ],
        edges: [
          mkEdge('e0', 't',  'tm'),
          mkEdge('e1', 'tm', 'b', 'success'),
          mkEdge('e2', 'tm', 'c', 'failure'),
        ],
      } as any;
      expect(() => svc.validate(def)).not.toThrow();
    });

    it('rejects a terminal with two outgoing edges when one lacks a description', () => {
      const def = {
        nodes: [
          { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: 'pick' } },
          { id: 'b',  type: 'end',      position: { x: 0, y: 0 }, data: { label: 'B' } },
          { id: 'c',  type: 'end',      position: { x: 0, y: 0 }, data: { label: 'C' } },
        ],
        edges: [
          mkEdge('e0', 't',  'tm'),
          mkEdge('e1', 'tm', 'b', 'success'),
          mkEdge('e2', 'tm', 'c', ''),
        ],
      } as any;
      expect(() => svc.validate(def)).toThrow(/description/i);
    });

    it('still accepts a single-edge terminal with no description', () => {
      const def = {
        nodes: [
          { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
          { id: 'ht', type: 'http',     position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://example.com' } },
        ],
        edges: [
          mkEdge('e0', 't',  'tm'),
          mkEdge('e1', 'tm', 'ht'),
        ],
      } as any;
      expect(() => svc.validate(def)).not.toThrow();
    });
  });
});

describe('WorkflowService agent CRUD', () => {
  it('coderKindForAgent reads the coder from the agent\'s graph — null when it launches none', () => {
    expect(svc.coderKindForAgent(agentId)).toBeNull(); // no workflow yet
    svc.saveForAgent(agentId, validDef);
    expect(svc.coderKindForAgent(agentId)).toBeNull(); // plain shell terminal, no coder
    svc.saveForAgent(agentId, {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'c', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'codex …', liveCoder: { kind: 'codex' } } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'c' }],
    } as WorkflowDefinition);
    expect(svc.coderKindForAgent(agentId)).toBe('codex');
  });

  it('saveForAgent inserts then bumps version on second save', () => {
    const v1 = svc.saveForAgent(agentId, validDef);
    expect(v1.version).toBe(1);
    const v2 = svc.saveForAgent(agentId, validDef);
    expect(v2.version).toBe(2);
    expect(v2.id).toBe(v1.id);
  });

  it('saveForAgent throws on optimistic-concurrency version mismatch', () => {
    svc.saveForAgent(agentId, validDef);       // v1
    svc.saveForAgent(agentId, validDef);       // v2
    expect(() => svc.saveForAgent(agentId, validDef, { expectedVersion: 1 }))
      .toThrow(/version conflict|expected v1|stale/i);
  });

  it('saveForAgent with matching expectedVersion succeeds', () => {
    const w1 = svc.saveForAgent(agentId, validDef);          // v1
    expect(() => svc.saveForAgent(agentId, validDef, { expectedVersion: w1.version })).not.toThrow();
  });

  it('saveForAgent without expectedVersion still works (back-compat, no check)', () => {
    svc.saveForAgent(agentId, validDef);
    expect(() => svc.saveForAgent(agentId, validDef)).not.toThrow();
  });

  it('saveForAgent with expectedVersion on a brand-new agent (no existing row) succeeds', () => {
    // No prior save for this agent. expectedVersion is moot when there's
    // nothing to conflict with — it should create v1 without throwing.
    const freshId = ids.agentEntity();
    getDb().insert(agentEntities).values({
      id: freshId, serverId: 'srv_test', name: 'fresh', sortOrder: 1,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any).run();
    expect(() => svc.saveForAgent(freshId, validDef, { expectedVersion: 1 })).not.toThrow();
  });

  it('ensureDefaultForAgent returns existing when present', () => {
    const v1 = svc.saveForAgent(agentId, validDef);
    const got = svc.ensureDefaultForAgent(agentId);
    expect(got.id).toBe(v1.id);
    expect(got.version).toBe(1);
  });

  it('ensureDefaultForAgent creates default when missing', () => {
    const got = svc.ensureDefaultForAgent(agentId);
    // The planner-free general seed is a lone job-started trigger: one
    // node, no chat, no edges.
    expect(got.definition.nodes).toHaveLength(1);
    expect(got.definition.nodes[0].type).toBe('trigger');
    expect((got.definition.nodes[0].data as any).kind).toBe('job-started');
    expect(got.definition.edges).toHaveLength(0);
    expect(got.version).toBe(1);
  });
});

describe('WorkflowService job fork + save + promote', () => {
  it('forkForJob copies agent master and pins forkedFromVersion', () => {
    const master = svc.saveForAgent(agentId, validDef);
    const fork = svc.forkForJob(jobId, agentId);
    expect(fork.agentId).toBe(agentId);
    expect(fork.forkedFromVersion).toBe(master.version);
    expect(fork.definition).toEqual(validDef);
  });

  it('forkForJob is idempotent — second call returns same row', () => {
    svc.saveForAgent(agentId, validDef);
    const a = svc.forkForJob(jobId, agentId);
    const b = svc.forkForJob(jobId, agentId);
    expect(a.id).toBe(b.id);
  });

  it('forkForJob auto-creates agent default if missing', () => {
    const fork = svc.forkForJob(jobId, agentId);
    // The planner-free general seed is a lone job-started trigger: one
    // node, no chat, no edges.
    expect(fork.definition.nodes).toHaveLength(1);
    expect(fork.definition.nodes[0].type).toBe('trigger');
    expect((fork.definition.nodes[0].data as any).kind).toBe('job-started');
    expect(fork.definition.edges).toHaveLength(0);
    expect(svc.getForAgent(agentId)).not.toBeNull();
  });

  it('getJobWorkflows reads many jobs\' forks in one go, keyed by job — absent for a job with none', () => {
    svc.saveForAgent(agentId, validDef);
    const otherJob = ids.job();
    getDb().insert(jobs).values({ id: otherJob, serverId: 'srv_test', projectId: 'proj_test', agentId, createdAt: Date.now(), updatedAt: Date.now() } as any).run();
    const a = svc.forkForJob(jobId, agentId);
    const b = svc.forkForJob(otherJob, agentId);
    const got = svc.getJobWorkflows([jobId, otherJob, 'job_missing']);
    expect([...got.keys()].sort()).toEqual([jobId, otherJob].sort());
    expect(got.get(jobId)).toEqual(svc.getJobWorkflow(jobId));
    expect(got.get(otherJob)!.id).toBe(b.id);
    expect(got.get(jobId)!.id).toBe(a.id);
    expect(svc.getJobWorkflows([]).size).toBe(0);
  });

  it('saveJobWorkflow updates the job\'s forked copy without touching agent master', () => {
    svc.saveForAgent(agentId, validDef);
    svc.forkForJob(jobId, agentId);
    const newDef: WorkflowDefinition = {
      nodes: [{ id: 't', type: 'trigger', position: { x: 5, y: 5 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    svc.saveJobWorkflow(jobId, newDef);
    expect(svc.getJobWorkflow(jobId)!.definition).toEqual(newDef);
    // Master untouched
    expect(svc.getForAgent(agentId)!.definition).toEqual(validDef);
  });

  it('saveJobWorkflow throws when job not yet forked', () => {
    expect(() => svc.saveJobWorkflow(jobId, validDef)).toThrow(/fork/);
  });

  it('resetJobWorkflow re-syncs fork definition from master and re-pins version', () => {
    // Master v1 (validDef). Fork it, mutate the fork, bump master to v2, then reset.
    svc.saveForAgent(agentId, validDef);
    svc.forkForJob(jobId, agentId);
    const mutated: WorkflowDefinition = {
      nodes: [{ id: 't', type: 'trigger', position: { x: 9, y: 9 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    svc.saveJobWorkflow(jobId, mutated);
    expect(svc.getJobWorkflow(jobId)!.definition).toEqual(mutated);

    const masterV2 = svc.saveForAgent(agentId, validDef);
    expect(masterV2.version).toBe(2);

    const reset = svc.resetJobWorkflow(jobId);
    expect(reset).not.toBeNull();
    expect(reset!.definition).toEqual(validDef);
    expect(reset!.forkedFromVersion).toBe(masterV2.version);
  });

  it('resetJobWorkflow returns null when no fork exists', () => {
    expect(svc.resetJobWorkflow(jobId)).toBeNull();
  });

  it('resetJobWorkflow does not touch the agent master definition', () => {
    svc.saveForAgent(agentId, validDef);
    svc.forkForJob(jobId, agentId);
    const mutated: WorkflowDefinition = {
      nodes: [{ id: 't', type: 'trigger', position: { x: 9, y: 9 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    svc.saveJobWorkflow(jobId, mutated);

    svc.resetJobWorkflow(jobId);
    expect(svc.getForAgent(agentId)!.definition).toEqual(validDef);
  });
});

/** A coder agent's graph as a workspace stored it long ago: the template's shape, an old prompt. */
function storedCoderGraph(kind: 'claude' | 'codex', staleText: string): WorkflowDefinition {
  const graph = getTemplate(kind === 'codex' ? 'codex-widget' : 'claude-code-widget').graph;
  return {
    ...graph,
    nodes: graph.nodes.map((n) => n.type === 'terminal'
      ? { ...n, data: { ...n.data, command: `claude '${staleText}'`, liveCoder: { ...n.data.liveCoder!, chatPrompt: staleText } } }
      : n),
  };
}

const coderTerminal = (def: WorkflowDefinition) => coderNodesOf(def)[0]!;

describe('WorkflowService — a coding job runs the built-in coder, never a stored agent graph', () => {
  // Regression: a workspace's job agent stored the
  // widget coder prompt in a wording the live-chat migration did not match, so
  // every team job was told to narrate through `runhq say` to a customer.
  const STALE = 'Keep people informed using TWO channels — `runhq say` is the LIVE CHAT…';

  it('forks a Claude coder agent to the deployed built-in coder, not its stored prompt', () => {
    svc.saveForAgent(agentId, storedCoderGraph('claude', STALE));
    const fork = svc.forkForJob(jobId, agentId);
    const builtIn = coderTerminal(getTemplate('claude-code').graph);
    const terminal = coderTerminal(fork.definition);
    expect(terminal.data.command).toBe(builtIn.data.command);
    expect(terminal.data.liveCoder).toEqual(builtIn.data.liveCoder);
    expect(JSON.stringify(fork.definition)).not.toContain(STALE);
    expect(terminal.data.command).toContain('{{$job.liveChatInstructions}}');
    expect(fork.agentId).toBe(agentId);
    expect(fork.forkedFromVersion).toBe(0);
  });

  it('keeps the coder an agent runs: a Codex agent forks to the built-in Codex coder', () => {
    svc.saveForAgent(agentId, storedCoderGraph('codex', STALE));
    const fork = svc.forkForJob(jobId, agentId);
    expect(workflowCoderKind(fork.definition)).toBe('codex');
    expect(coderTerminal(fork.definition).data.command).toBe(coderTerminal(getTemplate('codex').graph).data.command);
  });

  it('resets an agent-less coder job to the built-in coder, not the empty design seed', () => {
    const quickJob = ids.job();
    getDb().insert(jobs).values({ id: quickJob, serverId: 'srv_test', projectId: 'proj_test', agentId: null, createdAt: Date.now(), updatedAt: Date.now() } as any).run();
    svc.forkForJob(quickJob, null, 'claude-code');
    const edited = storedCoderGraph('claude', STALE);
    svc.saveJobWorkflow(quickJob, edited);

    const reset = svc.resetJobWorkflow(quickJob)!;
    expect(workflowCoderKind(reset.definition)).toBe('claude');
    expect(coderTerminal(reset.definition).data.command).toBe(coderTerminal(getTemplate('claude-code').graph).data.command);
  });

  it('a reset after a switch to Codex stays on Codex', () => {
    svc.saveForAgent(agentId, storedCoderGraph('claude', STALE));
    const fork = svc.forkForJob(jobId, agentId);
    svc.saveJobWorkflow(jobId, switchCoderInDefinition(fork.definition, 'codex')!.definition);

    const reset = svc.resetJobWorkflow(jobId)!;
    expect(workflowCoderKind(reset.definition)).toBe('codex');
    expect(coderTerminal(reset.definition).data.command).toBe(coderTerminal(getTemplate('codex').graph).data.command);
  });
});

describe('WorkflowService.validate — edge conditions', () => {
  it('accepts a non-agentic multi-edge node when every edge but one has a condition', () => {
    // terminal with no instructions (non-agentic) → two end nodes;
    // one edge has a condition, the other has isDefault.
    const def = {
      nodes: [
        { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'tm',  type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } },
        { id: 'ok',  type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Success' } },
        { id: 'err', type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Error' } },
      ],
      edges: [
        { id: 'e0', source: 't',  target: 'tm' },
        { id: 'e1', source: 'tm', target: 'ok',  data: { description: 'success', condition: 'exit_code == 0' } },
        { id: 'e2', source: 'tm', target: 'err', data: { description: 'error',   isDefault: true } },
      ],
    } as any;
    expect(() => svc.validate(def)).not.toThrow();
  });

  it('rejects a non-agentic multi-edge node with no conditions and no isDefault', () => {
    // terminal with no instructions (non-agentic) → two end nodes; both edges are plain (no condition, no isDefault).
    const def = {
      nodes: [
        { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'tm',  type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } },
        { id: 'ok',  type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Success' } },
        { id: 'err', type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Error' } },
      ],
      edges: [
        { id: 'e0', source: 't',  target: 'tm' },
        { id: 'e1', source: 'tm', target: 'ok',  data: { description: 'success' } },
        { id: 'e2', source: 'tm', target: 'err', data: { description: 'error' } },
      ],
    } as any;
    expect(() => svc.validate(def)).toThrow(WorkflowValidationError);
  });

  it('accepts an agentic multi-edge node (instructions present) without conditions', () => {
    // terminal WITH instructions (agentic) → two end nodes; no conditions needed.
    const def = {
      nodes: [
        { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'tm',  type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi', instructions: 'pick the right branch' } },
        { id: 'ok',  type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Success' } },
        { id: 'err', type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Error' } },
      ],
      edges: [
        { id: 'e0', source: 't',  target: 'tm' },
        { id: 'e1', source: 'tm', target: 'ok',  data: { description: 'success' } },
        { id: 'e2', source: 'tm', target: 'err', data: { description: 'error' } },
      ],
    } as any;
    expect(() => svc.validate(def)).not.toThrow();
  });

  it('rejects a condition that is not parseable filtrex', () => {
    // edge with a malformed condition expression.
    const def = {
      nodes: [
        { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } },
        { id: 'e',  type: 'end',      position: { x: 0, y: 0 }, data: { label: 'Done' } },
      ],
      edges: [
        { id: 'e0', source: 't',  target: 'tm' },
        { id: 'e1', source: 'tm', target: 'e', data: { description: 'done', condition: 'priority ==' } },
      ],
    } as any;
    expect(() => svc.validate(def)).toThrow(WorkflowValidationError);
  });

  it('rejects a condition on an edge out of a trigger node', () => {
    // edge from trigger to terminal with a condition set.
    const def = {
      nodes: [
        { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } },
      ],
      edges: [
        { id: 'e0', source: 't', target: 'tm', data: { condition: 'priority == "high"' } },
      ],
    } as any;
    expect(() => svc.validate(def)).toThrow(WorkflowValidationError);
  });

  it('accepts a trigger node with multiple outgoing edges and no conditions (fan-out semantics inherited)', () => {
    // trigger fans out to two terminal nodes; no conditions — fan-out is allowed.
    const def = {
      nodes: [
        { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'tm1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo 1' } },
        { id: 'tm2', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo 2' } },
      ],
      edges: [
        { id: 'e0', source: 't', target: 'tm1', data: { description: 'path 1' } },
        { id: 'e1', source: 't', target: 'tm2', data: { description: 'path 2' } },
      ],
    } as any;
    expect(() => svc.validate(def)).not.toThrow();
  });
});

describe('WorkflowService job cron sync', () => {
  const db = () => getDb();

  it('saveJobWorkflow calls cronSync.scheduleSync with kind:job', () => {
    const calls: { owner: any; v: number; s: any[] }[] = [];
    const cronSync: any = {
      scheduleSync: (owner: any, v: number, s: any[]) => calls.push({ owner, v, s }),
    };
    const svc2 = new WorkflowService(db(), cronSync);

    const localAgentId = ids.agentEntity();
    const localJobId = ids.job();
    db().insert(agentEntities).values({
      id: localAgentId, serverId: 'srv_test', name: 'cron-agent', sortOrder: 10,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any).run();
    db().insert(jobs).values({
      id: localJobId, serverId: 'srv_test', projectId: 'proj_test', agentId: localAgentId,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any).run();

    svc2.forkForJob(localJobId, localAgentId);

    const newDef = {
      nodes: [
        { id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '* * * * *' } },
        { id: 'end',  type: 'end',     position: { x: 100, y: 0 }, data: {} },
      ],
      edges: [{ id: 'e', source: 'trig', target: 'end' }],
    };
    svc2.saveJobWorkflow(localJobId, newDef as any);

    const jobCall = calls.find(c => c.owner.kind === 'job');
    expect(jobCall).toBeDefined();
    expect(jobCall!.owner.jobId).toBe(localJobId);
    expect(jobCall!.s).toEqual([{ triggerNodeId: 'trig', schedule: '* * * * *' }]);
  });

  it('saveJobWorkflow syncs empty schedules when the cron is removed', () => {
    const calls: { owner: any; v: number; s: any[] }[] = [];
    const cronSync: any = {
      scheduleSync: (owner: any, v: number, s: any[]) => calls.push({ owner, v, s }),
    };
    const svc2 = new WorkflowService(db(), cronSync);

    const localAgentId = ids.agentEntity();
    const localJobId = ids.job();
    db().insert(agentEntities).values({
      id: localAgentId, serverId: 'srv_test', name: 'cron-agent-b', sortOrder: 11,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any).run();
    db().insert(jobs).values({
      id: localJobId, serverId: 'srv_test', projectId: 'proj_test', agentId: localAgentId,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any).run();

    svc2.forkForJob(localJobId, localAgentId);
    svc2.saveJobWorkflow(localJobId, { nodes: [], edges: [] } as any);

    const jobCall = calls.find(c => c.owner.kind === 'job');
    expect(jobCall).toBeDefined();
    expect(jobCall!.s).toEqual([]);
  });
});

describe('WorkflowService legacy strip', () => {
  function seedLegacyAgent(id: string) {
    getDb().insert(agentEntities).values({
      id,
      serverId: 'srv_test',
      name: `legacy-${id}`,
      sortOrder: 99,
      createdAt: 0,
      updatedAt: 0,
    } as any).run();
  }

  it('strips legacy branch nodes (and edges touching them) on read', () => {
    const legacyDef = {
      nodes: [
        { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'br', type: 'branch',   position: { x: 0, y: 0 }, data: { expression: 'true' } },
        { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } },
      ],
      edges: [
        { id: 'e1', source: 't',  target: 'br' },
        { id: 'e2', source: 'br', target: 'tm', data: { branch: 'true' } },
      ],
    };
    seedLegacyAgent('agent_legacy_branch');
    getDb().insert(agentWorkflows).values({
      id: 'aw_legacy_b', agentId: 'agent_legacy_branch', version: 1,
      definition: JSON.stringify(legacyDef), createdAt: 0, updatedAt: 0,
    }).run();

    const wf = svc.getForAgent('agent_legacy_branch');
    expect(wf?.definition.nodes.find(n => (n as any).type === 'branch')).toBeUndefined();
    expect(wf?.definition.edges.find(e => e.source === 'br' || e.target === 'br')).toBeUndefined();
    expect(wf?.definition.nodes.map(n => n.id)).toEqual(['t', 'tm']);
  });

  it('strips legacy manual-trigger nodes (and edges touching them) on read', () => {
    const legacyDef = {
      nodes: [
        { id: 'mt', type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'manual' } },
        { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } },
      ],
      edges: [
        { id: 'e1', source: 'mt', target: 'tm' },
      ],
    };
    seedLegacyAgent('agent_legacy_manual');
    getDb().insert(agentWorkflows).values({
      id: 'aw_legacy_m', agentId: 'agent_legacy_manual', version: 1,
      definition: JSON.stringify(legacyDef), createdAt: 0, updatedAt: 0,
    }).run();

    const wf = svc.getForAgent('agent_legacy_manual');
    expect(wf?.definition.nodes.find(n => n.type === 'trigger')).toBeUndefined();
    expect(wf?.definition.edges.find(e => e.source === 'mt' || e.target === 'mt')).toBeUndefined();
    expect(wf?.definition.nodes.map(n => n.id)).toEqual(['tm']);
  });

  describe('stripLegacyNodes — agent and router strips', () => {
    it('strips agent nodes and their incident edges on read', () => {
      // Raw legacy definition: top-level 'agent' type node (not an executor node).
      // Cast as any because 'agent' as a standalone top-level type is being removed from the schema.
      const legacyDef = {
        nodes: [
          { id: 't',   type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'ag',  type: 'agent',   position: { x: 0, y: 0 }, data: {} },
          { id: 'end', type: 'end',     position: { x: 0, y: 0 }, data: { label: 'Done' } },
        ],
        edges: [
          { id: 'e1', source: 't',   target: 'ag' },
          { id: 'e2', source: 'ag',  target: 'end' },
        ],
      } as any;
      seedLegacyAgent('agent_legacy_agent_node');
      getDb().insert(agentWorkflows).values({
        id: 'aw_legacy_ag', agentId: 'agent_legacy_agent_node', version: 1,
        definition: JSON.stringify(legacyDef), createdAt: 0, updatedAt: 0,
      }).run();

      const wf = svc.getForAgent('agent_legacy_agent_node');
      expect(wf?.definition.nodes.find(n => (n as any).type === 'agent')).toBeUndefined();
      expect(wf?.definition.edges.find(e => e.source === 'ag' || e.target === 'ag')).toBeUndefined();
      expect(wf?.definition.nodes.map(n => n.id)).toEqual(['t', 'end']);
    });

    it('strips router nodes and their incident edges on read', () => {
      const legacyDef = {
        nodes: [
          { id: 't',   type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'r',   type: 'router',  position: { x: 0, y: 0 }, data: {} },
          { id: 'end', type: 'end',     position: { x: 0, y: 0 }, data: { label: 'Done' } },
        ],
        edges: [
          { id: 'e1', source: 't', target: 'r'   },
          { id: 'e2', source: 'r', target: 'end' },
        ],
      } as any;
      seedLegacyAgent('agent_legacy_router_node');
      getDb().insert(agentWorkflows).values({
        id: 'aw_legacy_rt', agentId: 'agent_legacy_router_node', version: 1,
        definition: JSON.stringify(legacyDef), createdAt: 0, updatedAt: 0,
      }).run();

      const wf = svc.getForAgent('agent_legacy_router_node');
      expect(wf?.definition.nodes.find(n => (n as any).type === 'router')).toBeUndefined();
      expect(wf?.definition.edges.find(e => e.source === 'r' || e.target === 'r')).toBeUndefined();
      expect(wf?.definition.nodes.map(n => n.id)).toEqual(['t', 'end']);
    });

    it('strips browser nodes and their incident edges on read', () => {
      const legacyDef = {
        nodes: [
          { id: 't',   type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'b',   type: 'browser', position: { x: 0, y: 0 }, data: { action: 'visit', target: 'https://example.com' } },
          { id: 'end', type: 'end',     position: { x: 0, y: 0 }, data: { label: 'Done' } },
        ],
        edges: [
          { id: 'e1', source: 't', target: 'b'   },
          { id: 'e2', source: 'b', target: 'end' },
        ],
      } as any;
      seedLegacyAgent('agent_legacy_browser_node');
      getDb().insert(agentWorkflows).values({
        id: 'aw_legacy_br', agentId: 'agent_legacy_browser_node', version: 1,
        definition: JSON.stringify(legacyDef), createdAt: 0, updatedAt: 0,
      }).run();

      const wf = svc.getForAgent('agent_legacy_browser_node');
      expect(wf?.definition.nodes.find(n => (n as any).type === 'browser')).toBeUndefined();
      expect(wf?.definition.edges.find(e => e.source === 'b' || e.target === 'b')).toBeUndefined();
      expect(wf?.definition.nodes.map(n => n.id)).toEqual(['t', 'end']);
    });

    it('warns once per stripped type to console', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const legacyDef = {
        nodes: [
          { id: 't',   type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'ag',  type: 'agent',   position: { x: 0, y: 0 }, data: {} },
          { id: 'r',   type: 'router',  position: { x: 0, y: 0 }, data: {} },
          { id: 'end', type: 'end',     position: { x: 0, y: 0 }, data: { label: 'Done' } },
        ],
        edges: [
          { id: 'e1', source: 't',  target: 'ag'  },
          { id: 'e2', source: 'ag', target: 'r'   },
          { id: 'e3', source: 'r',  target: 'end' },
        ],
      } as any;
      seedLegacyAgent('agent_legacy_warn_test');
      getDb().insert(agentWorkflows).values({
        id: 'aw_legacy_wt', agentId: 'agent_legacy_warn_test', version: 1,
        definition: JSON.stringify(legacyDef), createdAt: 0, updatedAt: 0,
      }).run();

      svc.getForAgent('agent_legacy_warn_test');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('legacy agent node'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('legacy router node'));
      warn.mockRestore();
    });
  });
});
