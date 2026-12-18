/**
 * `/api/init` filters every agent through `resolveAgentPermissions` for a
 * non-owner viewer. Each call re-read the viewer's roles (@everyone, the
 * assignments, then one row per assigned role) and the category + agent
 * overrides — five or more statements PER AGENT, ~2,200 for the dogfood
 * workspace's 432 agents, 210 ms of every init in the live CPU profile.
 * The viewer's grants are the same for every agent in the batch; only the
 * overrides differ, and those come in two statements for the whole batch.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { RoleService } from './RoleService.js';
import { categories, chatChannels } from '../db/schema.js';
import type { Agent } from '@runhq/server-protocol';

const serverId = 'srv';
const agent = (id: string, categoryId: string | null = null): Agent => ({ id, categoryId } as Agent);

describe('RoleService.filterVisibleAgents', () => {
  let svc: RoleService;
  let statements: () => number;
  /** Real agent + category rows (ids as given) so the override tables' foreign keys hold. */
  const seed = (agents: Agent[]) => {
    const db = getDb();
    const now = new Date();
    for (const c of new Set(agents.map((a) => a.categoryId).filter((x): x is string => !!x))) {
      db.insert(categories).values({ id: c, serverId, name: c, sortOrder: 0, createdAt: now }).run();
    }
    for (const a of agents) {
      db.insert(chatChannels).values({ id: a.id, serverId, name: a.id, enabledFeatures: JSON.stringify(['agent']), categoryId: a.categoryId ?? null, createdAt: now, updatedAt: now }).run();
    }
  };
  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new RoleService(getDb());
    svc.ensureDefaultRoles(serverId);
    // @everyone does not grant view_agent by default; give the viewer's base grant a role.
    const viewer = svc.createRole(serverId, { name: 'viewer', permissions: { view_agent: true } });
    svc.assignRole(serverId, 'viewer', viewer.id);
    const raw = (getDb() as unknown as { $client: { prepare: (sql: string) => unknown } }).$client;
    const orig = raw.prepare.bind(raw);
    let n = 0;
    raw.prepare = ((sql: string) => { n++; return orig(sql); }) as typeof raw.prepare;
    statements = () => { const v = n; n = 0; return v; };
  });
  afterEach(() => closeDb());

  it('answers a batch with a bounded number of statements, not several per agent', () => {
    const agents = Array.from({ length: 400 }, (_, i) => agent(`agent_${i}`, i % 3 === 0 ? 'cat_a' : null));
    statements();
    const visible = svc.filterVisibleAgents(serverId, 'viewer', agents, false);
    expect(visible).toHaveLength(400);
    expect(statements()).toBeLessThanOrEqual(6);
  });

  it('applies category and agent overrides exactly as the per-agent resolution does', () => {
    const agents = [agent('agent_plain'), agent('agent_in_hidden', 'cat_hidden'), agent('agent_secret'), agent('agent_rescued', 'cat_hidden'), agent('agent_other_role_cat', 'cat_hidden')];
    seed(agents);
    const viewerRole = svc.getUserRoles(serverId, 'viewer')[0];
    const other = svc.createRole(serverId, { name: 'other', permissions: {} });
    // a category the viewer's role is denied in; one agent there is rescued by an agent-level allow;
    // a plain agent denied by an agent-level override; an override on a role the viewer lacks is ignored
    svc.setCategoryOverride('cat_hidden', { roleId: viewerRole.id, deny: { view_agent: true } });
    svc.setAgentOverride('agent_secret', { roleId: viewerRole.id, deny: { view_agent: true } });
    svc.setAgentOverride('agent_rescued', { roleId: viewerRole.id, allow: { view_agent: true } });
    svc.setAgentOverride('agent_other_role_cat', { roleId: other.id, allow: { view_agent: true } });
    const perAgent = agents.filter((a) => svc.resolveAgentPermissions(serverId, 'viewer', a.id, a.categoryId, false).view_agent === true).map((a) => a.id);
    expect(perAgent).toEqual(['agent_plain', 'agent_rescued']);
    expect(svc.filterVisibleAgents(serverId, 'viewer', agents, false).map((a) => a.id)).toEqual(perAgent);
    // and a viewer whose roles include administrator sees everything, overrides or not
    const admin = svc.createRole(serverId, { name: 'admin', permissions: { administrator: true } });
    svc.assignRole(serverId, 'boss', admin.id);
    expect(svc.filterVisibleAgents(serverId, 'boss', agents, false)).toHaveLength(5);
  });
});
