import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type {
  AgentEntity,
  AgentCharacter,
  AgentRuntime,
  AgentStatus,
  CreateAgentEntityInput,
  UpdateAgentEntityInput,
} from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { agentEntities, jobs, type AgentEntityRow } from '../db/schema.js';
import type { WorkflowService } from '../workflow/service.js';
import { getTemplate } from '../workflow/templates.js';

/** Minimal interface so AgentEntityService can cross-join agents × projects in listForWidgetMirror(). */
export interface AgentEntityProjectService {
  /** Returns all workspace project IDs for this server. */
  listProjectIds(serverId: string): string[];
}

export interface WidgetMirrorAgent {
  id: string;
  name: string;
  description: string | null;
  /** Whether a widget moderator may hand a ticket to it — the server's job agent only. */
  exposed: boolean;
  serverId: string;
  workspaceProjectId: string;
}

export class AgentEntityService {
  constructor(
    private db: DrizzleDb,
    private workflowSvc: WorkflowService,
    private projectSvc?: AgentEntityProjectService,
  ) {}

  private toAgentEntity(row: AgentEntityRow): AgentEntity {
    return {
      id: row.id,
      serverId: row.serverId,
      name: row.name,
      description: row.description ?? null,
      character: (row.character as AgentCharacter) ?? null,
      systemPrompt: row.systemPrompt ?? null,
      model: row.model ?? null,
      enabledTools: row.enabledTools ? JSON.parse(row.enabledTools) : [],
      startingFolder: row.startingFolder ?? null,
      startingCommand: row.startingCommand ?? null,
      jobStartCommand: row.jobStartCommand ?? null,
      capabilities: row.capabilities ?? null,
      memory: row.memory ? JSON.parse(row.memory) : null,
      runtime: (row.runtime as AgentRuntime) ?? 'peonbot',
      config: row.config ? JSON.parse(row.config) : null,
      autoStartTasks: row.autoStartTasks ?? true,
      undeletable: row.undeletable ?? false,
      sortOrder: row.sortOrder,
      starterTemplate: (row.starterTemplate as AgentEntity['starterTemplate']) ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  get(id: string): AgentEntity | null {
    const row = this.db.select().from(agentEntities).where(eq(agentEntities.id, id)).get();
    if (!row) return null;
    const entity = this.toAgentEntity(row);

    // Attach active session count
    const activeSessions = this.db.select().from(jobs)
      .where(eq(jobs.agentId, id)).all()
      .filter(s => s.status !== 'completed');
    entity.activeJobCount = activeSessions.length;

    // Derive current status from active sessions
    if (activeSessions.some(s => s.status === 'working')) {
      entity.currentStatus = 'working';
    } else if (activeSessions.some(s => s.status === 'needs_help')) {
      entity.currentStatus = 'needs_help';
    } else if (activeSessions.some(s => s.status === 'paused')) {
      entity.currentStatus = 'idle'; // paused sessions don't make agent "working"
    } else {
      entity.currentStatus = 'idle';
    }

    return entity;
  }

  list(serverId: string): AgentEntity[] {
    const rows = this.db.select().from(agentEntities)
      .where(eq(agentEntities.serverId, serverId))
      .orderBy(agentEntities.sortOrder)
      .all();
    return rows.map(row => {
      const entity = this.toAgentEntity(row);
      // Light version: just count active sessions
      const active = this.db.select().from(jobs)
        .where(eq(jobs.agentId, row.id)).all()
        .filter(s => s.status !== 'completed');
      entity.activeJobCount = active.length;
      entity.currentStatus = active.some(s => s.status === 'working') ? 'working'
        : active.some(s => s.status === 'needs_help') ? 'needs_help' : 'idle';
      return entity;
    });
  }

  /**
   * Returns one row per (agent × workspace project) — ALL agents, with
   * `exposed` set on the server's job agent alone (Server settings › Agent
   * defaults › Jobs): a ticket a widget moderator hands to an agent goes to the
   * agent every job runs on, so there is no second, per-agent list to keep in
   * step. The BE mirrors every agent so it can resolve display names (e.g. the
   * chat support agent's header name); only the exposed row is assignable by
   * widget users, and with no job agent set nobody is.
   *
   * This cross-product is the shape required by WidgetAgentMirrorPush: the BE
   * mirror table is keyed by (serverId, workspaceProjectId, agentId), so the
   * same agent appears once per project on the server.
   *
   * Returns an empty array when no projectService was injected or when there
   * are no agents / no projects — both are valid "nothing to push" states.
   */
  listForWidgetMirror(serverId: string, jobAgentId: string | null): WidgetMirrorAgent[] {
    if (!this.projectSvc) return [];

    const rows = this.db.select().from(agentEntities)
      .all()
      .filter(row => row.serverId === serverId);

    if (rows.length === 0) return [];

    const projectIds = this.projectSvc.listProjectIds(serverId);
    if (projectIds.length === 0) return [];

    const result: WidgetMirrorAgent[] = [];
    for (const row of rows) {
      for (const projectId of projectIds) {
        result.push({
          id: row.id,
          name: row.name,
          description: row.description ?? null,
          exposed: row.id === jobAgentId,
          serverId: row.serverId,
          workspaceProjectId: projectId,
        });
      }
    }
    return result;
  }

  create(input: CreateAgentEntityInput, createdBy?: string, createdByName?: string): AgentEntity {
    const id = ids.agentEntity();
    const now = Date.now();
    const template = getTemplate(input.template ?? 'general');
    this.db.insert(agentEntities).values({
      id,
      serverId: input.serverId,
      name: input.name,
      description: input.description || null,
      character: (input.character as typeof agentEntities.$inferInsert.character) ?? null,
      systemPrompt: input.systemPrompt || template.systemPrompt || null,
      model: input.model || null,
      enabledTools: input.enabledTools?.length ? JSON.stringify(input.enabledTools) : JSON.stringify(['terminal']),
      startingFolder: input.startingFolder || null,
      startingCommand: input.startingCommand || null,
      jobStartCommand: input.jobStartCommand || null,
      capabilities: input.capabilities || null,
      runtime: input.runtime || 'peonbot',
      config: input.config ? JSON.stringify(input.config) : null,
      starterTemplate: template.id,
      autoStartTasks: input.autoStartTasks ?? true,
      undeletable: false,
      sortOrder: input.sortOrder ?? 0,
      createdBy: createdBy || null,
      createdByName: createdByName || null,
      createdAt: now,
      updatedAt: now,
    }).run();
    this.workflowSvc.saveForAgent(id, template.graph);
    return this.get(id)!;
  }

  update(id: string, input: UpdateAgentEntityInput): AgentEntity | null {
    const existing = this.get(id);
    if (!existing) return null;

    const updates: Record<string, unknown> = { updatedAt: Date.now() };
    if (input.name !== undefined) updates.name = input.name;
    if (input.description !== undefined) updates.description = input.description;
    if (input.character !== undefined) updates.character = input.character;
    if (input.systemPrompt !== undefined) updates.systemPrompt = input.systemPrompt;
    if (input.model !== undefined) updates.model = input.model;
    if (input.enabledTools !== undefined) updates.enabledTools = JSON.stringify(input.enabledTools);
    if (input.startingFolder !== undefined) updates.startingFolder = input.startingFolder;
    if (input.startingCommand !== undefined) updates.startingCommand = input.startingCommand;
    if (input.jobStartCommand !== undefined) updates.jobStartCommand = input.jobStartCommand;
    if (input.capabilities !== undefined) updates.capabilities = input.capabilities;
    if (input.memory !== undefined) updates.memory = input.memory ? JSON.stringify(input.memory) : null;
    if (input.runtime !== undefined) updates.runtime = input.runtime;
    if (input.config !== undefined) updates.config = input.config ? JSON.stringify(input.config) : null;
    if (input.autoStartTasks !== undefined) updates.autoStartTasks = input.autoStartTasks;
    if (input.sortOrder !== undefined) updates.sortOrder = input.sortOrder;

    this.db.update(agentEntities).set(updates).where(eq(agentEntities.id, id)).run();
    return this.get(id)!;
  }

  delete(id: string): boolean {
    const entity = this.get(id);
    if (!entity || entity.undeletable) return false;
    const result = this.db.delete(agentEntities).where(eq(agentEntities.id, id)).run();
    return result.changes > 0;
  }

  clone(id: string, createdBy?: string, createdByName?: string): AgentEntity | null {
    const source = this.get(id);
    if (!source) return null;

    const sourceWorkflow = this.workflowSvc.getForAgent(id);

    const newId = ids.agentEntity();
    const now = Date.now();
    this.db.insert(agentEntities).values({
      id: newId,
      serverId: source.serverId,
      name: `${source.name} (copy)`,
      description: source.description ?? null,
      character: (source.character as typeof agentEntities.$inferInsert.character) ?? null,
      systemPrompt: source.systemPrompt ?? null,
      model: source.model ?? null,
      enabledTools: JSON.stringify(source.enabledTools ?? []),
      startingFolder: source.startingFolder ?? null,
      startingCommand: source.startingCommand ?? null,
      jobStartCommand: source.jobStartCommand ?? null,
      capabilities: source.capabilities ?? null,
      memory: null,
      runtime: source.runtime,
      config: source.config ? JSON.stringify(source.config) : null,
      autoStartTasks: source.autoStartTasks,
      undeletable: false,
      sortOrder: 0,
      createdBy: createdBy ?? null,
      createdByName: createdByName ?? null,
      createdAt: now,
      updatedAt: now,
    }).run();

    if (sourceWorkflow) {
      this.workflowSvc.saveForAgent(newId, sourceWorkflow.definition);
    }

    return this.get(newId);
  }

  updateMemory(id: string, memory: Record<string, unknown>): AgentEntity | null {
    const existing = this.get(id);
    if (!existing) return null;
    this.db.update(agentEntities).set({
      memory: JSON.stringify(memory),
      updatedAt: Date.now(),
    }).where(eq(agentEntities.id, id)).run();
    return this.get(id)!;
  }
}
