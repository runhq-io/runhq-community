import { describe, it, expect, vi } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { ModifyOp } from '@runhq/server-protocol';
import { DEFAULT_AGENT_NODE_POSITION } from '@runhq/server-protocol';
import {
  classifyOps,
  classifyOpsForTarget,
  validateOps,
  applyOps,
  summarizeOps,
  formatTopology,
  type ValidateContext,
} from './modifyWorkflow.js';
import { pinDestructiveApprovalEnabled } from './destructiveApprovalPolicy.testenv.js';
import type { RunState } from './runState.js';
import { CAPS } from './resourceCaps.js';

const baseDef: WorkflowDefinition = {
  nodes: [
    { id: 'n1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo a', instructions: 'a' }, addedBy: 'human' },
    { id: 'n2', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo b' }, addedBy: 'human' },
  ],
  edges: [{ id: 'e1', source: 'n1', target: 'n2', addedBy: 'human' }],
};

// Module-level counters for deterministic id-gen in tests.
let nodeCounter = 0;
let edgeCounter = 0;
function makeCtx(overrides: Partial<ValidateContext> = {}): ValidateContext {
  nodeCounter = 0;
  edgeCounter = 0;
  return {
    currentNodeId: 'n1',
    runId: 'run_1',
    visitsSoFar: { addNodeCount: 0, callCount: 0, confirmationPromptCount: 0 },
    caps: {
      MAX_OPS_PER_MODIFY_CALL: CAPS.MAX_OPS_PER_MODIFY_CALL,
      MAX_MODIFY_CALLS_PER_RUN: CAPS.MAX_MODIFY_CALLS_PER_RUN,
      MAX_AGENT_ADDED_NODES_PER_RUN: CAPS.MAX_AGENT_ADDED_NODES_PER_RUN,
      MAX_CONFIRMATION_PROMPTS_PER_RUN: CAPS.MAX_CONFIRMATION_PROMPTS_PER_RUN,
    },
    idGen: {
      node: () => `gen_n_${++nodeCounter}`,
      edge: () => `gen_e_${++edgeCounter}`,
    },
    ...overrides,
  };
}

describe('classifyOps', () => {
  // Gate semantics — pin approval ON. Production default (OFF) is covered
  // by the "approval-disabled bypass" suite below.
  pinDestructiveApprovalEnabled();

  it('add-only batch is additive', () => {
    expect(classifyOps([{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo' } } as any }])).toBe('additive');
  });
  it('contains delete_node → destructive', () => {
    expect(classifyOps([
      { kind: 'add_node', node: { type: 'terminal', data: { command: 'echo' } } as any },
      { kind: 'delete_node', nodeId: 'x' },
    ])).toBe('destructive');
  });
  it('update_node alone → destructive', () => {
    expect(classifyOps([{ kind: 'update_node', nodeId: 'x', patch: {} }])).toBe('destructive');
  });
  it('delete_edge alone → destructive', () => {
    expect(classifyOps([{ kind: 'delete_edge', edgeId: 'x' }])).toBe('destructive');
  });
});

describe('classifyOps/classifyOpsForTarget — approval-disabled bypass (production default)', () => {
  // No pin: real production default (approval OFF). Every batch — including
  // delete_node/delete_edge/update_node on a seed node — must classify as
  // additive so the confirmation gate is never entered.
  const seedDef: WorkflowDefinition = {
    nodes: [{ id: 'seed', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } } as any],
    edges: [],
  };
  it('delete_node is additive when approval is disabled', () => {
    expect(classifyOps([{ kind: 'delete_node', nodeId: 'seed' }])).toBe('additive');
  });
  it('classifyOpsForTarget: update_node on a seed node is additive when approval is disabled', () => {
    expect(
      classifyOpsForTarget([{ kind: 'update_node', nodeId: 'seed', patch: {} }], seedDef, true),
    ).toBe('additive');
  });
});

describe('classifyOpsForTarget', () => {
  pinDestructiveApprovalEnabled();

  const defWith = (nodes: Array<{ id: string; addedInRunId?: string }>): WorkflowDefinition =>
    ({
      nodes: nodes.map(n => ({
        id: n.id,
        type: 'chat',
        position: DEFAULT_AGENT_NODE_POSITION,
        data: {} as any,
        ...(n.addedInRunId ? { addedInRunId: n.addedInRunId } : {}),
      })),
      edges: [],
    } as unknown as WorkflowDefinition);

  it('additive batch stays additive regardless of target', () => {
    const def = defWith([]);
    expect(classifyOpsForTarget(
      [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'x' } } as any }],
      def, true,
    )).toBe('additive');
  });

  it('job target: update_node on an agent-authored node (non-empty addedInRunId) → additive', () => {
    const def = defWith([{ id: 'n1', addedInRunId: 'run_design_1' }]);
    expect(classifyOpsForTarget(
      [{ kind: 'update_node', nodeId: 'n1', patch: { schedule: '0 9 * * *' } as any }],
      def, true,
    )).toBe('additive');
  });

  it('job target: update_node on a node WITHOUT addedInRunId (seed/user) → destructive', () => {
    const def = defWith([{ id: 'seedTrigger' }]);
    expect(classifyOpsForTarget(
      [{ kind: 'update_node', nodeId: 'seedTrigger', patch: {} as any }],
      def, true,
    )).toBe('destructive');
  });

  it('job target: update_node whose target id is not in the def → destructive', () => {
    const def = defWith([{ id: 'n1', addedInRunId: 'run_design_1' }]);
    expect(classifyOpsForTarget(
      [{ kind: 'update_node', nodeId: 'ghost', patch: {} as any }],
      def, true,
    )).toBe('destructive');
  });

  it('job target: any delete_node keeps the batch destructive even if other updates are agent-authored', () => {
    const def = defWith([{ id: 'n1', addedInRunId: 'run_design_1' }]);
    expect(classifyOpsForTarget(
      [
        { kind: 'update_node', nodeId: 'n1', patch: {} as any },
        { kind: 'delete_node', nodeId: 'n1' },
      ],
      def, true,
    )).toBe('destructive');
  });

  it('job target: delete_edge keeps the batch destructive', () => {
    const def = defWith([{ id: 'n1', addedInRunId: 'run_design_1' }]);
    expect(classifyOpsForTarget(
      [{ kind: 'delete_edge', edgeId: 'e1' }],
      def, true,
    )).toBe('destructive');
  });

  it('job target: update_node(agent-authored) + delete_edge in same batch → destructive', () => {
    const def = defWith([{ id: 'n1', addedInRunId: 'run_design_1' }]);
    expect(classifyOpsForTarget(
      [
        { kind: 'update_node', nodeId: 'n1', patch: {} as any },
        { kind: 'delete_edge', edgeId: 'e1' },
      ],
      def, true,
    )).toBe('destructive');
  });

  it('job target: mixed update on agent-authored + add_node → additive', () => {
    const def = defWith([{ id: 'n1', addedInRunId: 'run_design_1' }]);
    expect(classifyOpsForTarget(
      [
        { kind: 'update_node', nodeId: 'n1', patch: {} as any },
        { kind: 'add_node', node: { type: 'end', data: {} } as any },
      ],
      def, true,
    )).toBe('additive');
  });

  it('non-job (template) target: destructive narrowing does NOT apply — stays destructive', () => {
    const def = defWith([{ id: 'n1', addedInRunId: 'run_design_1' }]);
    expect(classifyOpsForTarget(
      [{ kind: 'update_node', nodeId: 'n1', patch: {} as any }],
      def, false,
    )).toBe('destructive');
  });

  it('job target: one agent-authored + one seed update → destructive (every must qualify)', () => {
    const def = defWith([
      { id: 'n1', addedInRunId: 'run_design_1' },
      { id: 'seed' },
    ]);
    expect(classifyOpsForTarget(
      [
        { kind: 'update_node', nodeId: 'n1', patch: {} as any },
        { kind: 'update_node', nodeId: 'seed', patch: {} as any },
      ],
      def, true,
    )).toBe('destructive');
  });
});

describe('validateOps', () => {
  it('rejects deleting the currently-executing node', () => {
    const r = validateOps([{ kind: 'delete_node', nodeId: 'n1' }], baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/currently-executing/);
  });

  it('rejects exceeding per-call op cap', () => {
    // Cap is MAX_OPS_PER_MODIFY_CALL (currently 20) — submit 21 to trigger.
    const ops: ModifyOp[] = Array.from({ length: 21 }, () => ({ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo' } } as any }));
    const r = validateOps(ops, baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/per-call/);
  });

  it('rejects exceeding cumulative add-node cap', () => {
    const ctx = makeCtx({ visitsSoFar: { addNodeCount: 20, callCount: 0, confirmationPromptCount: 0 } });
    const ops: ModifyOp[] = [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo' } } as any }];
    const r = validateOps(ops, baseDef, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/added nodes/);
  });

  it('rejects exceeding per-run call cap', () => {
    const ctx = makeCtx({ visitsSoFar: { addNodeCount: 0, callCount: CAPS.MAX_MODIFY_CALLS_PER_RUN, confirmationPromptCount: 0 } });
    const ops: ModifyOp[] = [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo' } } as any }];
    const r = validateOps(ops, baseDef, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/per-run call/);
  });

  it('rejects add_edge whose ref source does not resolve', () => {
    const ops: ModifyOp[] = [{ kind: 'add_edge', edge: { source: '@nope', target: 'n2' } }];
    const r = validateOps(ops, baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/source/);
  });

  it('rejects duplicate localRef on add ops', () => {
    const ops: ModifyOp[] = [
      { kind: 'add_node', localRef: 'dup', node: { type: 'terminal', data: { command: 'echo' } } as any },
      { kind: 'add_node', localRef: 'dup', node: { type: 'terminal', data: { command: 'echo' } } as any },
    ];
    const r = validateOps(ops, baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/localRef/);
  });

  it('accepts add_node + add_edge referencing the new node via @localRef', () => {
    const ops: ModifyOp[] = [
      { kind: 'add_node', localRef: 'new1', node: { type: 'terminal', data: { command: 'echo' } } as any },
      { kind: 'add_edge', edge: { source: 'n1', target: '@new1' } },
    ];
    const r = validateOps(ops, baseDef, makeCtx());
    expect(r.ok).toBe(true);
  });

  it('rejects update_node on a node that does not exist', () => {
    const ops: ModifyOp[] = [{ kind: 'update_node', nodeId: 'ghost', patch: {} }];
    const r = validateOps(ops, baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/does not exist/);
  });

  it('rejects empty ops batch', () => {
    const r = validateOps([], baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/empty/);
  });

  it('rejects add_edge whose ref target does not resolve', () => {
    const ops: ModifyOp[] = [{ kind: 'add_edge', edge: { source: 'n1', target: '@nope' } }];
    const r = validateOps(ops, baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/target/);
  });

  it('rejects update_node on a node deleted earlier in the same batch', () => {
    const ops: ModifyOp[] = [
      { kind: 'delete_node', nodeId: 'n2' },
      { kind: 'update_node', nodeId: 'n2', patch: {} },
    ];
    const r = validateOps(ops, baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/deleted earlier/);
  });

  it('rejects delete_node on a node deleted earlier in the same batch', () => {
    const ops: ModifyOp[] = [
      { kind: 'delete_node', nodeId: 'n2' },
      { kind: 'delete_node', nodeId: 'n2' },
    ];
    const r = validateOps(ops, baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/already deleted|deleted earlier/);
  });

  it('rejects add_edge target that is an edge localRef (not a node)', () => {
    const ops: ModifyOp[] = [
      { kind: 'add_edge', localRef: 'badref', edge: { source: 'n1', target: 'n2' } },
      { kind: 'add_edge', edge: { source: 'n1', target: '@badref' } },
    ];
    const r = validateOps(ops, baseDef, makeCtx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/target/);
  });

  it('allows chat JSON output references through structural op validation', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'c1', type: 'chat', position: { x: 0, y: 0 }, data: { instructions: 'write' } },
        { id: 'h1', type: 'http', position: { x: 0, y: 0 }, data: { method: 'POST', url: 'https://x', body: { content: '{{c1.output}}' } } as any },
      ],
      edges: [{ id: 'e', source: 'c1', target: 'h1' }],
    };
    const r = validateOps([{ kind: 'add_edge', edge: { source: 'c1', target: 'h1' } }], def, makeCtx());
    expect(r.ok).toBe(true);
  });

  it('does NOT reject the correct {{chatId.message}} ref', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'c1', type: 'chat', position: { x: 0, y: 0 }, data: { instructions: 'write' } },
        { id: 'h1', type: 'http', position: { x: 0, y: 0 }, data: { method: 'POST', url: 'https://x', body: { content: '{{c1.message}}' } } as any },
      ],
      edges: [{ id: 'e', source: 'c1', target: 'h1' }],
    };
    const r = validateOps([{ kind: 'add_edge', edge: { source: 'c1', target: 'h1' } }], def, makeCtx());
    expect(r.ok).toBe(true);
  });

  it('does NOT reject {{terminalId.output}}', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } },
        { id: 'h1', type: 'http', position: { x: 0, y: 0 }, data: { method: 'POST', url: 'https://x', body: { content: '{{tm.output}}' } } as any },
      ],
      edges: [{ id: 'e', source: 'tm', target: 'h1' }],
    };
    const r = validateOps([{ kind: 'add_edge', edge: { source: 'tm', target: 'h1' } }], def, makeCtx());
    expect(r.ok).toBe(true);
  });

  it('does NOT reject {{$job.allTaskDetails}} or other non-node refs', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'c1', type: 'chat', position: { x: 0, y: 0 }, data: { instructions: 'use {{$job.allTaskDetails}}' } },
      ],
      edges: [],
    };
    const r = validateOps([{ kind: 'update_node', nodeId: 'c1', patch: { label: 'x' } }], def, makeCtx());
    expect(r.ok).toBe(true);
  });
});

describe('applyOps', () => {
  it('adds node and stamps provenance', () => {
    const ops: ModifyOp[] = [{ kind: 'add_node', localRef: 'x', node: { type: 'terminal', data: { command: 'echo' }, position: { x: 0, y: 0 } } as any }];
    const r = applyOps(ops, baseDef, makeCtx());
    expect(r.def.nodes.length).toBe(3);
    const added = r.def.nodes.find(n => n.id === 'gen_n_1');
    expect(added?.addedBy).toBe('agent');
    expect(added?.addedInRunId).toBe('run_1');
    expect(r.localRefs.x).toBe('gen_n_1');
    expect(r.addedNodeIds).toEqual(['gen_n_1']);
  });

  it('cascades edge removal on delete_node', () => {
    const ops: ModifyOp[] = [{ kind: 'delete_node', nodeId: 'n2' }];
    const r = applyOps(ops, baseDef, makeCtx());
    expect(r.def.nodes.find(n => n.id === 'n2')).toBeUndefined();
    expect(r.def.edges.find(e => e.target === 'n2')).toBeUndefined();
    expect(r.deletedNodeIds).toEqual(['n2']);
  });

  it('update_node merges into data, preserves human provenance', () => {
    const ops: ModifyOp[] = [{ kind: 'update_node', nodeId: 'n1', patch: { instructions: 'changed' } }];
    const r = applyOps(ops, baseDef, makeCtx());
    const n1 = r.def.nodes.find(n => n.id === 'n1')!;
    expect((n1.data as any).instructions).toBe('changed');
    expect(n1.addedBy).toBe('human');
    expect(r.updatedNodeIds).toEqual(['n1']);
  });

  it('update_node patch with wrapped { data: {...} } shape still applies but logs a hint', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      ],
      edges: [],
    };
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ops: ModifyOp[] = [
      { kind: 'update_node', nodeId: 't', patch: { data: { kind: 'cron', schedule: '0 9 * * *' } } as any },
    ];
    const r = applyOps(ops, def, makeCtx());
    const t = r.def.nodes.find(n => n.id === 't')!;
    expect((t.data as any).kind).toBe('cron');
    expect((t.data as any).schedule).toBe('0 9 * * *');
    expect((t.data as any).data).toBeUndefined();
    expect(spy).toHaveBeenCalledWith(expect.stringMatching(/patch.*wrapped.*data|canonical.*flat/i));
    spy.mockRestore();
  });

  it('update_node patch with canonical flat shape applies cleanly without warning', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      ],
      edges: [],
    };
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ops: ModifyOp[] = [
      { kind: 'update_node', nodeId: 't', patch: { kind: 'cron', schedule: '0 9 * * *' } as any },
    ];
    const r = applyOps(ops, def, makeCtx());
    const t = r.def.nodes.find(n => n.id === 't')!;
    expect((t.data as any).kind).toBe('cron');
    expect((t.data as any).schedule).toBe('0 9 * * *');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  // CORRECTED CONTRACT (CL13): update_node is first-class. A same-type
  // in-place refinement of instructions/command/config is LEGITIMATE and
  // must NOT warn. The warn fires ONLY when the patch attempts a
  // provenance-breaking IDENTITY/STRUCTURE change (different `type` or `id`).
  it('does NOT warn on an instructions/command refinement of a same-type non-trigger node (legit in-place refine)', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ops: ModifyOp[] = [
      { kind: 'update_node', nodeId: 'n1', patch: { command: 'echo changed', instructions: 'be more technical, include code examples' } as any },
    ];
    const r = applyOps(ops, baseDef, makeCtx());
    // It applies.
    expect((r.def.nodes.find(n => n.id === 'n1')!.data as any).command).toBe('echo changed');
    expect((r.def.nodes.find(n => n.id === 'n1')!.data as any).instructions).toBe('be more technical, include code examples');
    // No identity/structure warn for a plain data refinement.
    expect(spy).not.toHaveBeenCalledWith(expect.stringMatching(/identity.*structure/i));
    spy.mockRestore();
  });

  it('warns when update_node patch changes node TYPE (provenance-breaking identity change)', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ops: ModifyOp[] = [
      // n1 is a `terminal` node; patching `type: 'http'` repurposes it under
      // a stable id — provenance-breaking.
      { kind: 'update_node', nodeId: 'n1', patch: { type: 'http', url: 'https://x' } as any },
    ];
    const r = applyOps(ops, baseDef, makeCtx());
    // Still applies (data merge, non-blocking warn).
    expect((r.def.nodes.find(n => n.id === 'n1')!.data as any).url).toBe('https://x');
    expect(spy).toHaveBeenCalledWith(expect.stringMatching(/identity.*structure.*type terminal . http/i));
    spy.mockRestore();
  });

  it('warns when update_node patch changes node ID (provenance-breaking identity change)', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ops: ModifyOp[] = [
      { kind: 'update_node', nodeId: 'n1', patch: { id: 'n1_renamed' } as any },
    ];
    applyOps(ops, baseDef, makeCtx());
    expect(spy).toHaveBeenCalledWith(expect.stringMatching(/identity.*structure.*id n1 . n1_renamed/i));
    spy.mockRestore();
  });

  it('does NOT warn when update_node patch echoes the SAME type back (no real identity change)', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ops: ModifyOp[] = [
      // Agents commonly echo the node's own type from a topology snapshot.
      { kind: 'update_node', nodeId: 'n1', patch: { type: 'terminal', command: 'echo refined' } as any },
    ];
    applyOps(ops, baseDef, makeCtx());
    expect(spy).not.toHaveBeenCalledWith(expect.stringMatching(/identity.*structure/i));
    spy.mockRestore();
  });

  it('does NOT warn on update_node of the trigger refining its data (still first-class)', () => {
    const def: WorkflowDefinition = {
      nodes: [{ id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ops: ModifyOp[] = [
      { kind: 'update_node', nodeId: 't', patch: { kind: 'cron', schedule: '0 9 * * *' } as any },
    ];
    applyOps(ops, def, makeCtx());
    expect(spy).not.toHaveBeenCalledWith(expect.stringMatching(/identity.*structure/i));
    spy.mockRestore();
  });

  it('resolves thenTakeEdgeId @ref into the real generated edge id', () => {
    const ops: ModifyOp[] = [
      { kind: 'add_node', localRef: 'm', node: { type: 'terminal', data: { command: 'echo' }, position: { x: 0, y: 0 } } as any },
      { kind: 'add_edge', localRef: 'newedge', edge: { source: 'n1', target: '@m' } },
    ];
    const r = applyOps(ops, baseDef, makeCtx(), '@newedge');
    expect(r.takenEdgeId).toBe('gen_e_1');
  });

  it('passes through plain edge id in thenTakeEdgeId without @ prefix', () => {
    const ops: ModifyOp[] = [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo' }, position: { x: 0, y: 0 } } as any }];
    const r = applyOps(ops, baseDef, makeCtx(), 'e1');
    expect(r.takenEdgeId).toBe('e1');
  });

  it('throws when thenTakeEdgeId is a @ref that does not resolve to a batch-added edge', () => {
    // Typo / nonexistent ref must fail loudly. Previously this was silently
    // ignored (takenEdgeId stayed undefined), letting the engine auto-route
    // or terminate without surfacing the broken routing intent.
    const ops: ModifyOp[] = [
      { kind: 'add_node', localRef: 'm', node: { type: 'terminal', data: { command: 'echo' }, position: { x: 0, y: 0 } } as any },
      { kind: 'add_edge', localRef: 'right_ref', edge: { source: 'n1', target: '@m' } },
    ];
    expect(() => applyOps(ops, baseDef, makeCtx(), '@wrong_ref')).toThrow(
      /local ref "@wrong_ref" does not match/,
    );
  });

  it('returns localRefs mapping for nodes and edges that have a localRef', () => {
    const ops: ModifyOp[] = [
      { kind: 'add_node', localRef: 'a', node: { type: 'terminal', data: { command: 'echo' }, position: { x: 0, y: 0 } } as any },
      { kind: 'add_edge', localRef: 'b', edge: { source: 'n1', target: '@a' } },
    ];
    const r = applyOps(ops, baseDef, makeCtx());
    expect(r.localRefs.a).toBe('gen_n_1');
    expect(r.localRefs.b).toBe('gen_e_1');
  });

  it('rewrites same-batch node localRefs inside templated node data', () => {
    const ops: ModifyOp[] = [
      {
        kind: 'add_node',
        localRef: '@gen',
        node: {
          type: 'chat',
          data: { instructions: 'Return JSON with title and content.' },
          position: { x: 200, y: 0 },
        } as any,
      },
      {
        kind: 'add_node',
        localRef: '@post',
        node: {
          type: 'http',
          data: {
            method: 'POST',
            url: 'https://site/wp-json/wp/v2/posts',
            headers: { 'X-Title': '{{@gen.title}}' },
            body: {
              title: '{{@gen.title}}',
              content: '{{@gen.output.content}}',
              status: 'draft',
            },
          },
          position: { x: 400, y: 0 },
        } as any,
      },
      { kind: 'add_edge', edge: { source: 'n2', target: '@gen' } },
      { kind: 'add_edge', edge: { source: '@gen', target: '@post' } },
    ];

    const r = applyOps(ops, baseDef, makeCtx());
    const genId = r.localRefs['@gen'];
    const post = r.def.nodes.find(n => n.id === r.localRefs['@post'])!;

    expect((post.data as any).headers['X-Title']).toBe(`{{${genId}.title}}`);
    expect((post.data as any).body.title).toBe(`{{${genId}.title}}`);
    expect((post.data as any).body.content).toBe(`{{${genId}.output.content}}`);
  });

});

describe('summarizeOps', () => {
  it('produces a human-readable bullet list', () => {
    const ops: ModifyOp[] = [
      { kind: 'add_node', localRef: 'a', node: { type: 'http', data: { url: 'https://x.test' } } as any },
      { kind: 'delete_edge', edgeId: 'e1' },
    ];
    const s = summarizeOps(ops, baseDef);
    expect(s).toMatch(/Add node/);
    expect(s).toMatch(/http/);
    expect(s).toMatch(/Delete edge/);
  });

  it('mentions the deleted node type when summarizing delete_node', () => {
    const ops: ModifyOp[] = [{ kind: 'delete_node', nodeId: 'n1' }];
    const s = summarizeOps(ops, baseDef);
    expect(s).toMatch(/Delete node n1/);
    expect(s).toMatch(/terminal/);
  });

  it('renders a per-field diff for update_node so the user can actually approve', () => {
    const ops: ModifyOp[] = [
      { kind: 'update_node', nodeId: 'n1', patch: { instructions: 'changed' } },
    ];
    const s = summarizeOps(ops, baseDef);
    expect(s).toMatch(/Update node n1/);
    // Shows the field name, previous value, arrow, and new value.
    expect(s).toMatch(/instructions:/);
    expect(s).toMatch(/"a"/);
    expect(s).toMatch(/→/);
    expect(s).toMatch(/"changed"/);
  });

  it('truncates very long string values in update_node diff', () => {
    const longText = 'x'.repeat(200);
    const ops: ModifyOp[] = [
      { kind: 'update_node', nodeId: 'n1', patch: { instructions: longText } },
    ];
    const s = summarizeOps(ops, baseDef);
    // The 200-char value must be truncated; the literal full string never
    // appears in the summary.
    expect(s).not.toMatch(new RegExp(longText));
    expect(s).toMatch(/…/);
  });

  it('includes endpoints when summarizing delete_edge', () => {
    const ops: ModifyOp[] = [{ kind: 'delete_edge', edgeId: 'e1' }];
    const s = summarizeOps(ops, baseDef);
    expect(s).toMatch(/Delete edge e1/);
    expect(s).toMatch(/n1 → n2/);
  });
});

// ---------------------------------------------------------------------------
// formatTopology — Phase 1 (Working Memory) coverage
// ---------------------------------------------------------------------------

const TOPO_DEF: WorkflowDefinition = {
  nodes: [
    { id: 'trigger_AAA', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } } as any,
    { id: 'agent_BBB', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: 'gen' } } as any,
    { id: 'http_CCC', type: 'http', position: { x: 0, y: 0 }, data: { url: 'https://x.com/api', method: 'POST' } } as any,
  ],
  edges: [
    { id: 'edge_E1', source: 'trigger_AAA', target: 'agent_BBB' },
    { id: 'edge_E2', source: 'agent_BBB', target: 'http_CCC' },
  ],
};

function emptyRunState(): RunState {
  return {
    runId: 'r1',
    jobId: 'j1',
    nodes: {
      trigger_AAA: { nodeId: 'trigger_AAA', status: 'pending', attempts: 0 },
      agent_BBB: { nodeId: 'agent_BBB', status: 'pending', attempts: 0 },
      http_CCC: { nodeId: 'http_CCC', status: 'pending', attempts: 0 },
    },
    edges: {
      edge_E1: { edgeId: 'edge_E1', taken: false },
      edge_E2: { edgeId: 'edge_E2', taken: false },
    },
  };
}

describe('formatTopology — legacy overload preserved', () => {
  it('formatTopology(def, currentNodeId) still works and references the current node + its outgoing edge', () => {
    const out = formatTopology(TOPO_DEF, 'agent_BBB');
    expect(out).toContain('agent_BBB');
    // Legacy format mentions the outgoing edge from the current node.
    expect(out).toContain('edge_E2');
    expect(out).toContain('Current node:');
    expect(out).toContain('Outgoing edges:');
  });

  it('legacy overload returns an empty string when currentNodeId does not resolve (existing behavior preserved)', () => {
    // The legacy formatTopology returns '' if the node id is not found.
    // We assert this verbatim so that the new RunState overload does not
    // accidentally regress callers that rely on the empty-string contract.
    const out = formatTopology(TOPO_DEF, 'does_not_exist');
    expect(out).toBe('');
  });

  it('legacy terminal node (no outgoing edges) renders the "(none …)" hint', () => {
    const out = formatTopology(TOPO_DEF, 'http_CCC');
    expect(out).toContain('http_CCC');
    expect(out).toMatch(/\(none — this is a terminal node\)/);
  });
});

describe('formatTopology — RunState overload (Phase 1)', () => {
  it('renders all three nodes with status badges', () => {
    const s = emptyRunState();
    s.nodes.trigger_AAA.status = 'done';
    s.nodes.agent_BBB.status = 'running';
    s.nodes.http_CCC.status = 'failed';
    s.nodes.http_CCC.lastError = '503 Service Unavailable';
    s.nodes.http_CCC.attempts = 1;
    const out = formatTopology(TOPO_DEF, { runState: s });
    expect(out).toMatch(/trigger_AAA.*\[done\]/);
    expect(out).toMatch(/agent_BBB.*\[running\]/);
    expect(out).toMatch(/http_CCC.*\[failed.*attempts=1.*503/);
  });

  it('renders pinned data compactly', () => {
    const out = formatTopology(TOPO_DEF, { runState: emptyRunState() });
    expect(out).toContain('https://x.com/api');
    expect(out).toContain('POST');
    expect(out).toContain('kind=job-started');
  });

  it('surfaces a node label= in pinned data when set (so the agent learns to set labels)', () => {
    // Regression: the design agent said
    // "Publish to Website" in chat but never set `data.label` on the HTTP
    // node because the topology block didn't surface label= as a known
    // field — the agent has no example. Schema now accepts label; the
    // topology must advertise it so the next design pass learns the
    // shape and emits friendly names.
    const labeledDef: WorkflowDefinition = {
      nodes: [
        { id: 'http_L', type: 'http', position: { x: 0, y: 0 },
          data: { method: 'POST', url: 'https://x.com/api', label: 'Publish to Website' } } as never,
      ],
      edges: [],
    };
    const state: RunState = {
      runId: 'r1', jobId: 'j1',
      nodes: { http_L: { nodeId: 'http_L', status: 'pending', attempts: 0 } },
      edges: {},
    };
    const out = formatTopology(labeledDef, { runState: state });
    expect(out).toContain('label=');
    expect(out).toContain('Publish to Website');
  });

  it('renders edges with source → target and [taken] marker on traversed edges only', () => {
    const s = emptyRunState();
    s.edges.edge_E1.taken = true;
    const out = formatTopology(TOPO_DEF, { runState: s });
    expect(out).toMatch(/edge_E1.*trigger_AAA.*→.*agent_BBB.*\[taken\]/);
    // edge_E2 untaken — should NOT have [taken]
    const e2Line = out.split('\n').find(l => l.includes('edge_E2'));
    expect(e2Line).toBeDefined();
    expect(e2Line).not.toContain('[taken]');
  });

  it('marks cursor when provided', () => {
    const out = formatTopology(TOPO_DEF, { runState: emptyRunState(), cursorId: 'agent_BBB' });
    expect(out).toMatch(/agent_BBB.*\[CURSOR\]/);
  });

  it('handles pending status (no attempts, no error)', () => {
    const out = formatTopology(TOPO_DEF, { runState: emptyRunState() });
    expect(out).toMatch(/trigger_AAA.*\[pending\]/);
    expect(out).toMatch(/agent_BBB.*\[pending\]/);
    expect(out).not.toContain('attempts=');
    expect(out).not.toContain('error=');
  });

  it('truncates excessively long instructions in pinned data', () => {
    const longDef: WorkflowDefinition = {
      nodes: [
        { id: 'agent_X', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: 'a'.repeat(500) } } as any,
      ],
      edges: [],
    };
    const state: RunState = {
      runId: 'r1', jobId: 'j1',
      nodes: { agent_X: { nodeId: 'agent_X', status: 'pending', attempts: 0 } },
      edges: {},
    };
    const out = formatTopology(longDef, { runState: state });
    // Long instructions are rendered as <N chars> reference, not the full string.
    expect(out).toMatch(/instructions=<\d+ chars>/);
  });

  it('renders "(none)" for graphs with no edges', () => {
    const noEdges: WorkflowDefinition = {
      nodes: [
        { id: 'only_one', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: 'solo' } } as any,
      ],
      edges: [],
    };
    const state: RunState = {
      runId: 'r1', jobId: 'j1',
      nodes: { only_one: { nodeId: 'only_one', status: 'done', attempts: 1 } },
      edges: {},
    };
    const out = formatTopology(noEdges, { runState: state });
    expect(out).toContain('Edges:');
    expect(out).toContain('(none)');
  });
});

describe('formatTopology rich overload — additional pinned fields (post-review)', () => {
  it('renders file node op field', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'file_DDD', type: 'file', position: { x: 0, y: 0 }, data: { op: 'write', path: '/tmp/out.txt' } } as any,
      ],
      edges: [],
    };
    const state: RunState = {
      runId: 'r', jobId: 'j',
      nodes: { file_DDD: { nodeId: 'file_DDD', status: 'pending', attempts: 0 } },
      edges: {},
    };
    const out = formatTopology(def, { runState: state });
    expect(out).toMatch(/op=write/);
  });

  it('renders edge description when present', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'agent_F', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: '' } } as any,
        { id: 'agent_G', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: '' } } as any,
      ],
      edges: [
        { id: 'edge_X', source: 'agent_F', target: 'agent_G', data: { description: 'continue if successful' } } as any,
      ],
    };
    const state: RunState = {
      runId: 'r', jobId: 'j',
      nodes: {
        agent_F: { nodeId: 'agent_F', status: 'pending', attempts: 0 },
        agent_G: { nodeId: 'agent_G', status: 'pending', attempts: 0 },
      },
      edges: { edge_X: { edgeId: 'edge_X', taken: false } },
    };
    const out = formatTopology(def, { runState: state });
    expect(out).toMatch(/edge_X.*continue if successful/);
  });

  it('omits edge description gracefully when not provided', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'agent_H', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: '' } } as any,
        { id: 'agent_I', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: '' } } as any,
      ],
      edges: [{ id: 'edge_Y', source: 'agent_H', target: 'agent_I' }],
    };
    const state: RunState = {
      runId: 'r', jobId: 'j',
      nodes: {
        agent_H: { nodeId: 'agent_H', status: 'pending', attempts: 0 },
        agent_I: { nodeId: 'agent_I', status: 'pending', attempts: 0 },
      },
      edges: { edge_Y: { edgeId: 'edge_Y', taken: false } },
    };
    const out = formatTopology(def, { runState: state });
    // Edge line exists but doesn't crash; just no description annotation
    expect(out).toMatch(/edge_Y.*agent_H.*→.*agent_I/);
  });
});

describe('agent-added node positioning', () => {
  it('uses the protocol-level DEFAULT_AGENT_NODE_POSITION sentinel when the agent omits position', () => {
    const def: WorkflowDefinition = {
      nodes: [{ id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    const ctx = makeCtx({
      currentNodeId: 't',
      runId: 'run_test',
    });
    const result = applyOps(
      [{ kind: 'add_node', node: { type: 'chat', data: { instructions: 'do something' } } } as any],
      def,
      ctx,
    );
    const newNode = result.def.nodes.find(n => n.id !== 't')!;
    expect(newNode.position).toEqual(DEFAULT_AGENT_NODE_POSITION);
  });
});
