import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { AgentEntityService } from './AgentEntityService.js';
import { WorkflowService } from '../workflow/service.js';
import { SUPPORT_STARTER_PROMPT } from '../workflow/templates.js';

const SERVER_ID = 'srv_test';

let agentEntitySvc: AgentEntityService;
let workflowSvc: WorkflowService;

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  workflowSvc = new WorkflowService(getDb());
  agentEntitySvc = new AgentEntityService(getDb(), workflowSvc);
});

/** Helper: builds a service with a stubbed project list for listForWidgetMirror() tests. */
function makeServiceWithProjects(projectIds: string[]): AgentEntityService {
  return new AgentEntityService(getDb(), workflowSvc, {
    listProjectIds: () => projectIds,
  });
}

describe('AgentEntityService.create', () => {
  it('creates and retrieves an agent entity', () => {
    const agent = agentEntitySvc.create({ serverId: SERVER_ID, name: 'my-agent' });
    expect(agent.id).toBeTruthy();
    expect(agent.name).toBe('my-agent');
    expect(agent.serverId).toBe(SERVER_ID);
  });

  it('creates a default workflow alongside the new agent', () => {
    const agent = agentEntitySvc.create({ serverId: SERVER_ID, name: 'workflow-agent' });
    const wf = workflowSvc.getForAgent(agent.id);
    expect(wf).not.toBeNull();
    // The default ('general') template is a lone job-started trigger (the
    // in-graph planner was retired), so the seed graph has a single node.
    expect(wf!.definition.nodes).toHaveLength(1);
    expect(wf!.version).toBe(1);
  });

  it('records the starter template on the agent (defaulting to general)', () => {
    const plain = agentEntitySvc.create({ serverId: SERVER_ID, name: 'plain' });
    expect(plain.starterTemplate).toBe('general');

    const strict = agentEntitySvc.create({ serverId: SERVER_ID, name: 'strict', template: 'claude-code-widget' });
    expect(strict.starterTemplate).toBe('claude-code-widget');
    // …and persists across a re-read.
    expect(agentEntitySvc.get(strict.id)!.starterTemplate).toBe('claude-code-widget');
    // The strict template seeds a built trigger → worktree → live-coder → terminal graph.
    expect(workflowSvc.getForAgent(strict.id)!.definition.nodes).toHaveLength(4);
  });

  it('starts a support agent with the support starter prompt and General\'s graph', () => {
    const support = agentEntitySvc.create({ serverId: SERVER_ID, name: 'Suha', template: 'support' });
    expect(support.starterTemplate).toBe('support');
    expect(support.systemPrompt).toBe(SUPPORT_STARTER_PROMPT);
    // The chat runs on the prompt, not the graph: a lone job-started trigger.
    expect(workflowSvc.getForAgent(support.id)!.definition.nodes).toHaveLength(1);
  });

  it('keeps a prompt given at creation over the template\'s starter', () => {
    const support = agentEntitySvc.create({ serverId: SERVER_ID, name: 'Mo', template: 'support', systemPrompt: 'Talk like a pirate.' });
    expect(support.systemPrompt).toBe('Talk like a pirate.');
  });

  it('gives templates without a starter prompt no prompt', () => {
    expect(agentEntitySvc.create({ serverId: SERVER_ID, name: 'plain' }).systemPrompt).toBeNull();
    expect(agentEntitySvc.create({ serverId: SERVER_ID, name: 'coder', template: 'claude-code' }).systemPrompt).toBeNull();
  });

  it('creates distinct workflows for distinct agents', () => {
    const a1 = agentEntitySvc.create({ serverId: SERVER_ID, name: 'agent-1' });
    const a2 = agentEntitySvc.create({ serverId: SERVER_ID, name: 'agent-2' });
    const wf1 = workflowSvc.getForAgent(a1.id);
    const wf2 = workflowSvc.getForAgent(a2.id);
    expect(wf1).not.toBeNull();
    expect(wf2).not.toBeNull();
    expect(wf1!.id).not.toBe(wf2!.id);
    expect(wf1!.agentId).toBe(a1.id);
    expect(wf2!.agentId).toBe(a2.id);
  });
});

describe('AgentEntityService CRUD', () => {
  it('get returns null for unknown id', () => {
    expect(agentEntitySvc.get('ae_notexist')).toBeNull();
  });

  it('list returns agents for a server in sortOrder', () => {
    agentEntitySvc.create({ serverId: SERVER_ID, name: 'alpha' });
    agentEntitySvc.create({ serverId: SERVER_ID, name: 'beta' });
    const list = agentEntitySvc.list(SERVER_ID);
    expect(list.length).toBe(2);
  });

  it('update modifies the agent entity', () => {
    const agent = agentEntitySvc.create({ serverId: SERVER_ID, name: 'original' });
    const updated = agentEntitySvc.update(agent.id, { name: 'renamed' });
    expect(updated?.name).toBe('renamed');
  });

  it('delete removes the agent entity', () => {
    const agent = agentEntitySvc.create({ serverId: SERVER_ID, name: 'to-delete' });
    const deleted = agentEntitySvc.delete(agent.id);
    expect(deleted).toBe(true);
    expect(agentEntitySvc.get(agent.id)).toBeNull();
  });

  it('delete refuses to remove undeletable agents', () => {
    // undeletable agents cannot be created via create(); insert directly
    const db = getDb();
    const id = ids.agentEntity();
    const now = Date.now();
    db.insert(agentEntities).values({
      id, serverId: SERVER_ID, name: 'system-agent',
      undeletable: true, sortOrder: 0, createdAt: now, updatedAt: now,
    } as any).run();
    expect(agentEntitySvc.delete(id)).toBe(false);
  });
});

import type { WorkflowDefinition } from '@runhq/server-protocol';

describe('AgentEntityService.clone', () => {
  it('copies all configurable fields and resets runtime ones', () => {
    const source = agentEntitySvc.create({
      serverId: SERVER_ID,
      name: 'orig',
      description: 'orig desc',
      character: 'witch',
      systemPrompt: 'You are orig.',
      model: 'claude-sonnet-4-6',
      enabledTools: ['terminal', 'ssh'],
      startingFolder: '/tmp/orig',
      startingCommand: 'echo hi',
      jobStartCommand: 'echo job',
      capabilities: 'cap-1',
      runtime: 'peonbot',
      config: { foo: 'bar' },
      autoStartTasks: false,
    });

    const clone = agentEntitySvc.clone(source.id);
    expect(clone).not.toBeNull();
    expect(clone!.id).not.toBe(source.id);
    expect(clone!.serverId).toBe(SERVER_ID);
    expect(clone!.name).toBe('orig (copy)');
    expect(clone!.description).toBe('orig desc');
    expect(clone!.character).toBe('witch');
    expect(clone!.systemPrompt).toBe('You are orig.');
    expect(clone!.model).toBe('claude-sonnet-4-6');
    expect(clone!.enabledTools).toEqual(['terminal', 'ssh']);
    expect(clone!.startingFolder).toBe('/tmp/orig');
    expect(clone!.startingCommand).toBe('echo hi');
    expect(clone!.jobStartCommand).toBe('echo job');
    expect(clone!.capabilities).toBe('cap-1');
    expect(clone!.runtime).toBe('peonbot');
    expect(clone!.config).toEqual({ foo: 'bar' });
    expect(clone!.autoStartTasks).toBe(false);
    expect(clone!.undeletable).toBe(false);
    expect(clone!.sortOrder).toBe(0);
    expect(clone!.memory).toBeNull();
  });

  it('copies the workflow definition into the new agent', () => {
    const source = agentEntitySvc.create({ serverId: SERVER_ID, name: 'wf-source' });
    // Replace the auto-created default workflow with a custom definition.
    const customDef: WorkflowDefinition = {
      nodes: [
        { id: 'n1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'n2', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo ok' } },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
    };
    workflowSvc.saveForAgent(source.id, customDef);

    const clone = agentEntitySvc.clone(source.id);
    expect(clone).not.toBeNull();
    const cloneWf = workflowSvc.getForAgent(clone!.id);
    expect(cloneWf).not.toBeNull();
    expect(cloneWf!.id).not.toBe(workflowSvc.getForAgent(source.id)!.id);
    expect(cloneWf!.version).toBe(1);
    expect(cloneWf!.definition).toEqual(customDef);
  });

  it('clones an agent that has no workflow row without creating one', () => {
    // Insert a bare row that bypasses ensureDefaultForAgent.
    const id = ids.agentEntity();
    const now = Date.now();
    getDb().insert(agentEntities).values({
      id, serverId: SERVER_ID, name: 'bare',
      enabledTools: '[]', sortOrder: 0,
      autoStartTasks: true,
      undeletable: false,
      createdAt: now, updatedAt: now,
    }).run();
    expect(workflowSvc.getForAgent(id)).toBeNull();

    const clone = agentEntitySvc.clone(id);
    expect(clone).not.toBeNull();
    expect(workflowSvc.getForAgent(clone!.id)).toBeNull();
  });

  it('returns null when the source agent does not exist', () => {
    expect(agentEntitySvc.clone('nonexistent')).toBeNull();
  });

  it('produces a deletable copy when cloning an undeletable agent', () => {
    const source = agentEntitySvc.create({ serverId: SERVER_ID, name: 'system-agent' });
    // Flip undeletable directly in the row (no public API for it).
    getDb().update(agentEntities).set({ undeletable: true }).where(eq(agentEntities.id, source.id)).run();
    const refreshed = agentEntitySvc.get(source.id);
    expect(refreshed!.undeletable).toBe(true);

    const clone = agentEntitySvc.clone(source.id);
    expect(clone).not.toBeNull();
    expect(clone!.undeletable).toBe(false);
  });
});

describe('AgentEntityService — widget mirror', () => {
  describe('listForWidgetMirror()', () => {
    it('returns empty array when no projectService is injected', () => {
      agentEntitySvc.create({ serverId: SERVER_ID, name: 'exposed' });
      // agentEntitySvc was constructed without projectSvc
      expect(agentEntitySvc.listForWidgetMirror(SERVER_ID, null)).toHaveLength(0);
    });

    it('returns empty array when there are no agents', () => {
      const svc = makeServiceWithProjects(['wsp_1', 'wsp_2']);
      expect(svc.listForWidgetMirror(SERVER_ID, null)).toHaveLength(0);
    });

    it('returns empty array when there are no projects', () => {
      const svc = makeServiceWithProjects([]);
      svc.create({ serverId: SERVER_ID, name: 'exposed' });
      expect(svc.listForWidgetMirror(SERVER_ID, null)).toHaveLength(0);
    });

    it('crosses agents × projects (1 agent, 2 projects → 2 rows)', () => {
      const svc = makeServiceWithProjects(['wsp_1', 'wsp_2']);
      const agent = svc.create({ serverId: SERVER_ID, name: 'Agent A' });
      const out = svc.listForWidgetMirror(SERVER_ID, null);
      expect(out).toHaveLength(2);
      expect(out.every(o => o.id === agent.id)).toBe(true);
      expect(out.map(o => o.workspaceProjectId).sort()).toEqual(['wsp_1', 'wsp_2']);
    });

    it('crosses agents × projects (2 agents, 2 projects → 4 rows)', () => {
      const svc = makeServiceWithProjects(['wsp_1', 'wsp_2']);
      svc.create({ serverId: SERVER_ID, name: 'Agent A' });
      svc.create({ serverId: SERVER_ID, name: 'Agent B' });
      expect(svc.listForWidgetMirror(SERVER_ID, null)).toHaveLength(4);
    });

    it('exposes the job agent alone; every other agent is mirrored for its name (chat naming ⊥ assignment)', () => {
      const svc = makeServiceWithProjects(['wsp_1']);
      const jobAgent = svc.create({ serverId: SERVER_ID, name: 'coder' });
      const chatOnly = svc.create({ serverId: SERVER_ID, name: 'chat-only' });
      const out = svc.listForWidgetMirror(SERVER_ID, jobAgent.id);
      expect(out).toHaveLength(2);
      expect(out.find(o => o.id === jobAgent.id)!.exposed).toBe(true);
      expect(out.find(o => o.id === chatOnly.id)!.exposed).toBe(false);
    });

    it('exposes nobody when the server has no job agent', () => {
      const svc = makeServiceWithProjects(['wsp_1', 'wsp_2']);
      svc.create({ serverId: SERVER_ID, name: 'coder' });
      svc.create({ serverId: SERVER_ID, name: 'support' });
      const out = svc.listForWidgetMirror(SERVER_ID, null);
      expect(out).toHaveLength(4);
      expect(out.some(o => o.exposed)).toBe(false);
    });

    it('carries name, description, serverId on each row', () => {
      const svc = makeServiceWithProjects(['wsp_1']);
      const named = svc.create({ serverId: SERVER_ID, name: 'Named Agent', description: 'Useful' });
      const [row] = svc.listForWidgetMirror(SERVER_ID, named.id);
      expect(row.name).toBe('Named Agent');
      expect(row.description).toBe('Useful');
      expect(row.exposed).toBe(true);
      expect(row.serverId).toBe(SERVER_ID);
      expect(row.workspaceProjectId).toBe('wsp_1');
    });

    it('excludes agents from a different serverId', () => {
      const svc = makeServiceWithProjects(['wsp_1']);
      // Insert agent for a different server directly to bypass create() serverId param
      svc.create({ serverId: 'srv_other', name: 'other-server-agent' });
      // listForWidgetMirror is called for SERVER_ID but the agent belongs to srv_other
      expect(svc.listForWidgetMirror(SERVER_ID, null)).toHaveLength(0);
    });
  });
});
