/**
 * workspaceSnapshot — load a workspace's stores from its `/api/init` snapshot.
 *
 * One response carries everything a client shows for a workspace: agents,
 * channels, projects, agent entities, tasks, jobs, roles, settings and the
 * unread counts. The client asks for the lean shape (`serverApi` `fetchInit`):
 * agents by id only, no archived job's channel, list-shaped task rows plus an
 * index of every task. The rest is fetched on demand — a task's body
 * (`ensureTodoBody`), settled history (`fetchSettledPage`), an archived job's
 * channel (`useJobBackingChannel`).
 *
 * The web (ServerPage) and the phone app (useServerConnection) both hydrate
 * through here, so the two load the same thing in the same request. They
 * once differed: the phone also fetched every list again on its own (every
 * channel, every agent with its system prompt, every task with its body) and
 * asked for the snapshot twice — several times the web's bytes on the slowest
 * link either ever uses.
 */
import type { Agent, AgentEntity, Category, Channel, Job, Project, ServerSettings, Todo, TodoIndexEntry } from '@runhq/server-protocol';
import { useAgentStore } from '../stores/agentStore';
import { useCategoryStore } from '../stores/categoryStore';
import { useRoleStore } from '../stores/roleStore';
import { useInstanceStore } from '../stores/instanceStore';
import { useChannelStore } from '../stores/channelStore';
import { useProjectStore } from '../stores/projectStore';
import { useAgentEntityStore } from '../stores/agentEntityStore';
import { useTodoStore } from '../stores/todoStore';
import { useJobStore } from '../stores/jobStore';
import { useServerSettingsStore } from '../stores/serverSettingsStore';
import { useConnectionStore } from '../stores/connectionStore';
import { agentsFromInit } from './initAgents';
import { baselineIds, reconcileRefresh, type SnapshotBaseline } from './refreshSnapshot';

/** The `/api/init` payload, as much of it as the stores read. Older servers omit the optional parts. */
export interface WorkspaceSnapshot {
  agents: Agent[];
  agentIds?: string[];
  categories?: Category[];
  /** Older servers' name for `categories`. */
  groups?: Category[];
  unifiedChannels?: Channel[];
  /** Legacy chat channels (full shape only; the lean shape sends none). */
  channels?: any[];
  roles: Parameters<ReturnType<typeof useRoleStore.getState>['hydrateRoles']>[0];
  myPermissions?: Record<string, boolean>;
  terminalInstances?: Parameters<ReturnType<typeof useInstanceStore.getState>['hydrate']>[0];
  coderTerminals?: Parameters<ReturnType<typeof useInstanceStore.getState>['hydrate']>[1];
  tanks: Project[];
  agentEntities?: AgentEntity[];
  todos?: Todo[];
  todoIndex?: TodoIndexEntry[];
  jobs?: Job[];
  chatMessageCounts?: Record<string, number>;
  serverSettings?: ServerSettings | null;
  /** This member's saved pane layouts (web: tabLayoutSync). */
  tabLayouts?: Record<string, unknown>;
}

/**
 * A payload that does not carry the entity lists is not an init response (a
 * proxy's 200, a truncated body). Hydrating its absences as "empty" would wipe
 * a workspace that is merely unreachable, so callers fail on it instead.
 */
export function assertWorkspaceSnapshot(data: unknown): asserts data is WorkspaceSnapshot {
  const d = data as Partial<WorkspaceSnapshot> | null | undefined;
  if (!Array.isArray(d?.agents) || !Array.isArray(d?.tanks)) {
    throw new Error('Malformed init payload (missing agents/tanks)');
  }
}

/**
 * What this client held when a REFRESH was requested (a reconnect's
 * re-hydrate, where the stores stay live while the snapshot is in flight).
 * Captured before the request goes out; see refreshSnapshot.
 */
export interface WorkspaceBaseline {
  projects: SnapshotBaseline;
  todos: SnapshotBaseline;
  jobs: SnapshotBaseline;
  entities: SnapshotBaseline;
}

export function captureWorkspaceBaseline(): WorkspaceBaseline {
  return {
    projects: baselineIds(useProjectStore.getState().projects.values()),
    todos: baselineIds(useTodoStore.getState().todos.values()),
    jobs: baselineIds(useJobStore.getState().jobs.values()),
    entities: baselineIds(useAgentEntityStore.getState().entities.values()),
  };
}

/**
 * The channel list the snapshot describes: the server's unified channels, plus
 * a channel synthesized for each agent whose channel was not sent (an older
 * server's legacy agents; a private channel this viewer may not open) and for
 * each legacy chat channel not yet in the unified table.
 */
function channelsFromSnapshot(data: WorkspaceSnapshot): Channel[] {
  const list: Channel[] = [...(data.unifiedChannels ?? [])];
  const ids = new Set(list.map((ch) => ch.id));
  const agentIds = new Set(data.agents.map((a) => a.id));
  for (const agent of data.agents as any[]) {
    if (ids.has(agent.id)) continue;
    list.push({
      id: agent.id,
      serverId: agent.serverId,
      name: agent.name,
      description: agent.objective || null,
      enabledFeatures: ['agent'],
      previewUrl: null,
      isPrivate: false,
      categoryId: agent.categoryId || null,
      sortOrder: agent.sortOrder || 0,
      createdBy: agent.createdBy || null,
      createdByName: null,
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      agentConfig: {
        systemPrompt: agent.systemPrompt,
        model: agent.model,
        character: agent.character,
        runtime: agent.runtime,
        config: agent.config,
        undeletable: agent.undeletable,
        monitoringIntervalMs: agent.monitoringIntervalMs,
      },
      agentRuntime: {
        channelId: agent.id,
        status: agent.status,
        objective: agent.objective,
        result: agent.result,
        error: agent.error,
        currentNode: agent.currentNode,
        currentNodeType: agent.currentNodeType,
        activeModality: agent.activeModality,
        executionType: agent.executionType,
        capabilities: agent.capabilities,
        lastSeen: agent.lastSeen,
        openclawPort: agent.openclawPort,
        openclawPid: agent.openclawPid,
        nextCheckAt: agent.nextCheckAt,
      },
    } as unknown as Channel);
  }
  for (const ch of data.channels ?? []) {
    if (ids.has(ch.id) || agentIds.has(ch.id)) continue;
    const features = ch.enabledFeatures?.length ? ch.enabledFeatures : (ch.previewUrl ? ['chat', 'preview'] : ['chat']);
    list.push({
      id: ch.id,
      serverId: ch.serverId,
      name: ch.name,
      description: ch.description || null,
      enabledFeatures: features,
      previewUrl: ch.previewUrl || null,
      isPrivate: ch.isPrivate || false,
      categoryId: ch.categoryId || null,
      sortOrder: ch.sortOrder || 0,
      createdBy: ch.createdBy || null,
      createdByName: ch.createdByName || null,
      createdAt: ch.createdAt,
      updatedAt: ch.updatedAt,
      agentConfig: null,
      agentRuntime: null,
    } as unknown as Channel);
  }
  return list;
}

/**
 * Load every store from the snapshot.
 *
 * `baseline`: null on a cold load (each store replaced wholesale); on a
 * refresh, what the client held when it asked — rows learned since are kept
 * rather than dropped by a snapshot assembled before them (reconcileRefresh).
 *
 * Returns the channel list it hydrated, which the unread seed baselines.
 */
export function applyWorkspaceSnapshot(
  data: WorkspaceSnapshot,
  baseline: WorkspaceBaseline | null = null,
): { channels: Channel[] } {
  const reconcile = <T extends { id: string }>(rows: readonly T[], current: Iterable<T>, known: SnapshotBaseline | undefined): T[] =>
    (known ? reconcileRefresh(rows, current, known) : [...rows]);

  useAgentStore.getState().hydrateAgents(agentsFromInit(data));
  useCategoryStore.getState().hydrateCategories(data.categories || data.groups || []);
  useRoleStore.getState().hydrateRoles(data.roles);
  useInstanceStore.getState().hydrate(data.terminalInstances ?? [], data.coderTerminals ?? {});

  const channels = channelsFromSnapshot(data);
  useChannelStore.getState().hydrateChannels(channels);

  useProjectStore.getState().hydrateProjects(reconcile(data.tanks, useProjectStore.getState().projects.values(), baseline?.projects));
  useAgentEntityStore.getState().hydrateEntities(reconcile(
    Array.isArray(data.agentEntities) ? data.agentEntities : [],
    useAgentEntityStore.getState().entities.values(),
    baseline?.entities,
  ));
  useTodoStore.getState().hydrateTodos(
    reconcile(Array.isArray(data.todos) ? data.todos : [], useTodoStore.getState().todos.values(), baseline?.todos),
    Array.isArray(data.todoIndex) ? data.todoIndex : undefined,
  );
  useJobStore.getState().hydrateJobs(reconcile(
    Array.isArray(data.jobs) ? data.jobs : [],
    useJobStore.getState().jobs.values(),
    baseline?.jobs,
  ));
  useServerSettingsStore.getState().hydrate(data.serverSettings ?? null);
  if (data.myPermissions) useConnectionStore.getState().setMyPermissions(data.myPermissions);

  return { channels };
}

/**
 * Each channel's current count for the unread baseline: a task channel counts
 * its tasks (from the index when there is one — the rows are only the active +
 * recently settled ones), any other its chat messages.
 */
export function snapshotUnreadEntries(data: WorkspaceSnapshot, channels: readonly Channel[]): Array<readonly [string, number]> {
  const chatMessageCounts = data.chatMessageCounts ?? {};
  const todosByChannel = new Map<string, number>();
  const countable: Array<{ channelId?: string | null }> = Array.isArray(data.todoIndex)
    ? data.todoIndex
    : (Array.isArray(data.todos) ? data.todos : []);
  for (const t of countable) {
    if (t?.channelId) todosByChannel.set(t.channelId, (todosByChannel.get(t.channelId) ?? 0) + 1);
  }
  return channels.map((ch) => {
    const isTodo = ch.type === 'todo' || ((!ch.type || ch.type === 'chat') && ch.name === 'todo');
    return [ch.id, isTodo ? (todosByChannel.get(ch.id) ?? 0) : (chatMessageCounts[ch.id] ?? 0)] as const;
  });
}
