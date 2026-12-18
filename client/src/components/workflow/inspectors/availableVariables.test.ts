import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import {
  computeAvailableVariables,
  findUnresolvedReferences,
  availableTemplateVariables,
} from './availableVariables';

const def: WorkflowDefinition = {
  nodes: [
    { id: 'trg', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'gen', type: 'chat', position: { x: 200, y: 0 }, data: { instructions: 'Return JSON.' } },
    { id: 'tm', type: 'terminal', position: { x: 400, y: 0 }, data: { command: 'echo hi' } },
    { id: 'post', type: 'http', position: { x: 600, y: 0 }, data: { method: 'POST', url: 'https://x.test' } },
  ],
  edges: [
    { id: 'e1', source: 'trg', target: 'gen' },
    { id: 'e2', source: 'gen', target: 'tm' },
    { id: 'e3', source: 'tm', target: 'post' },
  ],
};

describe('available workflow variables', () => {
  it('marks chat outputs as dynamically shaped', () => {
    const groups = computeAvailableVariables(def, 'post');
    const chatGroup = groups.find(group => group.prefix === 'gen');

    expect(chatGroup?.allowsDynamicFields).toBe(true);
  });

  it('allows dynamic chat JSON fields while still flagging unknown static fields', () => {
    const groups = computeAvailableVariables(def, 'post');

    expect(findUnresolvedReferences(['gen.title', 'gen.output.content'], groups)).toEqual([]);
    expect(findUnresolvedReferences(['tm.nope'], groups)).toEqual([
      { path: 'tm.nope', rootSegment: 'tm', rootResolvedButFieldDidNot: true },
    ]);
  });

  // Regression: the design agent built an http publish node
  // referencing {{secret.WP_URL}}/{{secret.WP_BASIC_AUTH}} and the inspector
  // flagged all of them red ("not a reachable upstream node or well-known
  // variable") even though the run resolved them fine. Secrets are a
  // well-known dynamic class.
  it('does NOT flag {{secret.NAME}} references (secrets are a well-known dynamic class)', () => {
    const groups = computeAvailableVariables(def, 'post');
    expect(findUnresolvedReferences(['secret.WP_URL', 'secret.WP_BASIC_AUTH'], groups)).toEqual([]);
  });

  it('does not surface a bare {{secret}} leaf in the picker (it needs a name segment)', () => {
    const vars = availableTemplateVariables(def, 'post');
    expect(vars.some(v => v.path === 'secret')).toBe(false);
  });

  // Same repro: an agentic terminal node (one with `instructions`) runs an
  // agent loop that can provide_output arbitrary fields ({title, content}); the
  // validator must not flag downstream references to those dynamic fields.
  it('treats an agentic terminal node (with instructions) as dynamically shaped', () => {
    const agenticDef: WorkflowDefinition = {
      nodes: [
        { id: 'trg', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '0 9 * * *' } },
        { id: 'tmw', type: 'terminal', position: { x: 200, y: 0 }, data: { command: 'claude -p "..."', instructions: 'Explore + write a post; provide_output {title, content}.' } },
        { id: 'pub', type: 'http', position: { x: 400, y: 0 }, data: { method: 'POST', url: 'https://x.test' } },
      ],
      edges: [
        { id: 'e1', source: 'trg', target: 'tmw' },
        { id: 'e2', source: 'tmw', target: 'pub' },
      ],
    };
    const groups = computeAvailableVariables(agenticDef, 'pub');
    expect(groups.find(g => g.prefix === 'tmw')?.allowsDynamicFields).toBe(true);
    expect(findUnresolvedReferences(['tmw.title', 'tmw.content'], groups)).toEqual([]);
  });

  it('still flags unknown fields on a NON-agentic terminal node (no instructions)', () => {
    const groups = computeAvailableVariables(def, 'post');
    expect(findUnresolvedReferences(['tm.title'], groups)).toEqual([
      { path: 'tm.title', rootSegment: 'tm', rootResolvedButFieldDidNot: true },
    ]);
  });

  // Regression: the design agent emitted a
  // file node path `draft-{{$date}}.md`. The inspector flagged it red
  // ("$date isn't a reachable upstream node or well-known variable") and
  // the run failed with `templating: unresolved reference {{$date}}`. The
  // platform should ship $date and $now as run-context builtins; both the
  // inspector validator and the engine must agree on the same allowlist.
  it('exposes $date and $now as run-context well-known variables', () => {
    const groups = computeAvailableVariables(def, 'post');
    const dateGroup = groups.find(g => g.prefix === '$date');
    const nowGroup = groups.find(g => g.prefix === '$now');
    expect(dateGroup, '$date must be in available variables').toBeDefined();
    expect(nowGroup, '$now must be in available variables').toBeDefined();
  });

  it('does NOT flag {{$date}} or {{$now}} as unresolved (validator agrees with engine)', () => {
    const groups = computeAvailableVariables(def, 'post');
    expect(findUnresolvedReferences(['$date', '$now'], groups)).toEqual([]);
  });

  // ─────────────────────────────────────────────────────────────────────
  // availableTemplateVariables — flattens groups → picker list
  //   - scalars emit a single leaf
  //   - objects expand into one entry per field
  //   - the picker auto-shows everything the engine actually populates
  //     and the validator already accepts; no per-inspector hardcoded list
  // ─────────────────────────────────────────────────────────────────────

  it('flattens scalar groups ($date, $now) into single leaf entries', () => {
    const vars = availableTemplateVariables(def, 'post');
    const paths = vars.map(v => v.path);
    expect(paths).toContain('$date');
    expect(paths).toContain('$now');
    // No dotted-field expansion on scalar groups.
    expect(paths.some(p => p.startsWith('$date.'))).toBe(false);
    expect(paths.some(p => p.startsWith('$now.'))).toBe(false);
  });

  it('expands object groups ($job) into one entry per field', () => {
    const vars = availableTemplateVariables(def, 'post');
    const jobPaths = vars.filter(v => v.path.startsWith('$job.')).map(v => v.path);
    expect(jobPaths.length).toBeGreaterThan(1);
    // Spot-check a few canonical $job fields the engine actually exposes.
    expect(jobPaths).toContain('$job.taskTitle');
    expect(jobPaths).toContain('$job.taskId');
  });

  it('exposes upstream node fields so the picker surfaces e.g. {{gen.title}}', () => {
    // The live blog-post pipeline needs `{{wnode_X.title}}` in the file
    // node's content/path. The picker must show those upstream-node leaves
    // — not just $-prefixed builtins.
    const vars = availableTemplateVariables(def, 'post');
    // `tm` is a terminal upstream of `post` with declared output fields.
    const tmEntries = vars.filter(v => v.path.startsWith('tm.'));
    expect(tmEntries.length).toBeGreaterThan(0);
  });

  it('carries each field description through to the picker entry', () => {
    const vars = availableTemplateVariables(def, 'post');
    const taskId = vars.find(v => v.path === '$job.taskId');
    expect(taskId?.desc.length ?? 0).toBeGreaterThan(0);
  });
});

/**
 * `{{$coder.sessionId}}` is how the codex templates resume a task's session. The
 * validator did not know the variable, so every codex Live Coder node shipped
 * with a red "not a reachable upstream node or well-known variable" banner on a
 * reference the engine resolves perfectly well.
 */
describe('$coder — the task\'s resumable coder session', () => {
  const coderDef: WorkflowDefinition = {
    nodes: [
      { id: 'trg', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'chat-message' } },
      { id: 'lc', type: 'live-coder', position: { x: 200, y: 0 }, data: { kind: 'codex', terminalId: 'terminal_1' } },
      { id: 'coder_tm', type: 'terminal', position: { x: 200, y: 200 }, data: { command: 'codex', liveCoder: { kind: 'codex' } } },
      { id: 'plain_tm', type: 'terminal', position: { x: 400, y: 200 }, data: { command: 'npm test' } },
    ],
    edges: [{ id: 'e1', source: 'trg', target: 'lc' }],
  };

  it('is available to a Live Coder node', () => {
    const groups = computeAvailableVariables(coderDef, 'lc');
    expect(findUnresolvedReferences(['$coder.sessionId'], groups)).toEqual([]);
    expect(availableTemplateVariables(coderDef, 'lc').map(v => v.path)).toContain('$coder.sessionId');
  });

  it('is available to a Terminal node that launches a coder', () => {
    const groups = computeAvailableVariables(coderDef, 'coder_tm');
    expect(findUnresolvedReferences(['$coder.sessionId'], groups)).toEqual([]);
  });

  it('is offered on a plain terminal too — the engine binds it there (as \'\') rather than throwing', () => {
    // A stored command the engine merely does not understand must not become a hard run
    // failure with the PTY already open. Every terminal node gets `$coder`; on one that
    // launches no coder it resolves to '' — there is no session, and '' says so.
    const groups = computeAvailableVariables(coderDef, 'plain_tm');
    expect(findUnresolvedReferences(['$coder.sessionId'], groups)).toEqual([]);
  });

  it('is NOT offered on a node that has no terminal at all', () => {
    const httpDef: WorkflowDefinition = {
      nodes: [
        { id: 'trg', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'h', type: 'http', position: { x: 200, y: 0 }, data: { method: 'POST', url: 'https://x.test' } },
      ],
      edges: [{ id: 'e', source: 'trg', target: 'h' }],
    };
    expect(findUnresolvedReferences(['$coder.sessionId'], computeAvailableVariables(httpDef, 'h'))).toEqual([
      { path: '$coder.sessionId', rootSegment: '$coder', rootResolvedButFieldDidNot: false },
    ]);
  });

  it("still flags a typo'd field on the group", () => {
    const groups = computeAvailableVariables(coderDef, 'lc');
    expect(findUnresolvedReferences(['$coder.sessionID'], groups)).toEqual([
      { path: '$coder.sessionID', rootSegment: '$coder', rootResolvedButFieldDidNot: true },
    ]);
  });
});

/**
 * `{{memory.namespace.key}}` is cross-run agent memory. The engine resolves it on
 * every node (memoryTemplateValue), and the runtime advertises it to agents in so
 * many words — but the validator did not know it, so every legitimate use was
 * flagged "not a reachable upstream node or well-known variable". Latent while only
 * `instructions` was checked; it would have surfaced the moment the Terminal
 * inspector started validating its Command too.
 */
describe('memory — cross-run agent memory', () => {
  it('accepts any namespace/key, on any node', () => {
    const groups = computeAvailableVariables(def, 'tm');
    expect(findUnresolvedReferences(['memory.deploys.lastSha', 'memory.anything.at.all'], groups)).toEqual([]);
  });

  it('is not offered as a click-to-insert leaf — a bare {{memory}} is meaningless', () => {
    expect(availableTemplateVariables(def, 'tm').map(v => v.path)).not.toContain('memory');
  });
});
