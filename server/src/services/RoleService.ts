import { eq, and, inArray } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type {
  ServerRole,
  UserRoleAssignment,
  ChannelRoleOverride,
  CategoryRoleOverride,
  AgentRoleOverride,
  ProjectRoleOverride,
  PermissionFlag,
  PermissionSet,
  CreateRoleInput,
  UpdateRoleInput,
  SetChannelOverrideInput,
  SetCategoryOverrideInput,
  SetAgentOverrideInput,
  SetProjectOverrideInput,
  ChatChannel,
  Channel,
  Agent,
} from '@runhq/server-protocol';
import { DEFAULT_EVERYONE_PERMISSIONS, ALL_PERMISSIONS } from '@runhq/server-protocol';

/**
 * What a teammate keeps on a private browser job its member shared (services/privacy/JobPrivacy.ts): seeing it, nothing
 * that sends to it, steers it, manages or deletes it.
 */
const READ_ONLY_FLAGS = ['view_channel', 'view_agent', 'view_preview', 'view_todos'] as const satisfies readonly PermissionFlag[];
import type { DrizzleDb } from '../db/index.js';

/** Who a job is the job OF: its owner (whose group it sits in; reassignable) and whoever started it (fixed). */
export interface JobPeople {
  jobId: string;
  ownerUserId: string | null;
  startedByUserId: string | null;
}

/** How the job behind a channel / agent id is found, one or a batch at a time (JobService). Set once at boot. */
export interface JobPeopleLookup {
  ofChannel(channelId: string): JobPeople | null;
  ofChannels(channelIds: string[]): Map<string, JobPeople>;
}

/**
 * What a job gives the people it is the job of, whatever their roles: all of it — reading its conversation, terminals
 * and graph, instructing it, and the job's own lifecycle (Resume, Unarchive…). A member's own job is theirs; a role
 * that leaves them without `view_agent` or `manage_jobs` is about everyone else's.
 */
const JOB_PEOPLE_FLAGS: PermissionFlag[] = ['view_channel', 'send_messages', 'view_agent', 'interact_agent', 'view_jobs', 'manage_jobs'];

/** What "See everyone's jobs" (`view_jobs`) gives on a teammate's job: opening it. Acting on it stays with the roles. */
const JOB_READER_FLAGS: PermissionFlag[] = ['view_channel', 'view_agent'];
import {
  serverRoles,
  userRoles,
  pendingRoleGrants,
  channelRoleOverrides,
  categoryRoleOverrides,
  agentRoleOverrides,
  projectRoleOverrides,
  chatChannels,
  type ServerRoleRow,
  type UserRoleRow,
  type ChannelRoleOverrideRow,
  type CategoryRoleOverrideRow,
  type AgentRoleOverrideRow,
  type ProjectRoleOverrideRow,
} from '../db/schema.js';

/** A role waiting for whoever signs in with this (lower-cased) email. */
export interface PendingRoleGrant {
  email: string;
  roleId: string;
}

/** Invite emails are compared case-insensitively everywhere (the BE included). */
export function normalizeGrantEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Rows per `IN (…)` — well under SQLite's historical 999 bound-variable cap. */
const IN_CHUNK = 500;

export class RoleService {
  constructor(private db: DrizzleDb) {}

  // =========================================================================
  // Admin mirror (workspace → BE)
  //
  // The BE mirrors our effective admin user set in server_members.is_admin so
  // that cloud-op permission checks (restart, destroy, etc.) succeed even when
  // this workspace is crashed. computeAdminSet is the projection; the hook
  // below notifies a registered listener on every mutation that could change
  // the set — the AdminMirrorPush service registers here and POSTs the full
  // list to BE with retry + coalescing.
  // =========================================================================

  private adminChangeListener: (() => void) | null = null;

  /** Register a callback invoked after any role mutation (the admin set, a role, an assignment, the order). */
  setAdminChangeListener(fn: () => void): void {
    this.adminChangeListener = fn;
  }

  /**
   * Returns the set of userIds who hold at least one role with the
   * administrator permission flag. Does not include implicit grants via
   * @everyone (that role is not expected to be administrator-flagged).
   */
  computeAdminSet(serverId: string): Set<string> {
    const roleRows = this.db
      .select({ id: serverRoles.id, permissions: serverRoles.permissions })
      .from(serverRoles)
      .where(eq(serverRoles.serverId, serverId))
      .all();

    const adminRoleIds: string[] = [];
    for (const r of roleRows) {
      try {
        const perms = JSON.parse(r.permissions) as PermissionSet;
        if (perms.administrator === true) adminRoleIds.push(r.id);
      } catch {
        // Malformed permission row — ignore; won't grant admin.
      }
    }

    if (adminRoleIds.length === 0) return new Set();

    const assignments = this.db
      .select({ userId: userRoles.userId })
      .from(userRoles)
      .where(and(
        eq(userRoles.serverId, serverId),
        inArray(userRoles.roleId, adminRoleIds),
      ))
      .all();

    return new Set(assignments.map((a) => a.userId));
  }

  /**
   * Every role but @everyone, and who holds each — what BE mirrors so the
   * widget can give each server role its own permissions and resolve a
   * teammate's from theirs. @everyone is left out: every member holds it,
   * which BE already knows from membership.
   */
  computeRoleSnapshot(serverId: string): {
    roles: { id: string; name: string; color: string | null; position: number }[];
    memberRoles: Record<string, string[]>;
  } {
    const roles = this.listRoles(serverId).filter((r) => !r.isEveryone);
    const known = new Set(roles.map((r) => r.id));
    const memberRoles: Record<string, string[]> = {};
    for (const { userId, roleId } of this.getAllUserRoleAssignments(serverId)) {
      if (!known.has(roleId)) continue;
      (memberRoles[userId] ??= []).push(roleId);
    }
    return {
      roles: roles.map((r) => ({ id: r.id, name: r.name, color: r.color, position: r.position })),
      memberRoles,
    };
  }

  private notifyAdminChange(): void {
    if (!this.adminChangeListener) return;
    try {
      this.adminChangeListener();
    } catch (err) {
      console.warn('[RoleService] admin change listener threw:', err);
    }
  }

  // =========================================================================
  // Row → Protocol Conversions
  // =========================================================================

  private toRole(row: ServerRoleRow): ServerRole {
    return {
      id: row.id,
      serverId: row.serverId,
      name: row.name,
      color: row.color,
      position: row.position,
      permissions: JSON.parse(row.permissions) as PermissionSet,
      isEveryone: row.isEveryone ?? false,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toAssignment(row: UserRoleRow): UserRoleAssignment {
    return {
      id: row.id,
      serverId: row.serverId,
      userId: row.userId,
      roleId: row.roleId,
      assignedAt: row.assignedAt.toISOString(),
    };
  }

  private toOverride(row: ChannelRoleOverrideRow): ChannelRoleOverride {
    return {
      id: row.id,
      channelId: row.channelId,
      roleId: row.roleId,
      allow: JSON.parse(row.allow) as PermissionSet,
      deny: JSON.parse(row.deny) as PermissionSet,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private toCategoryOverride(row: CategoryRoleOverrideRow): CategoryRoleOverride {
    return {
      id: row.id,
      categoryId: row.categoryId,
      roleId: row.roleId,
      allow: JSON.parse(row.allow) as PermissionSet,
      deny: JSON.parse(row.deny) as PermissionSet,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private toAgentOverride(row: AgentRoleOverrideRow): AgentRoleOverride {
    return {
      id: row.id,
      agentId: row.agentId,
      roleId: row.roleId,
      allow: JSON.parse(row.allow) as PermissionSet,
      deny: JSON.parse(row.deny) as PermissionSet,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private toProjectOverride(row: ProjectRoleOverrideRow): ProjectRoleOverride {
    return {
      id: row.id,
      projectId: row.projectId,
      roleId: row.roleId,
      allow: JSON.parse(row.allow) as PermissionSet,
      deny: JSON.parse(row.deny) as PermissionSet,
      createdAt: row.createdAt.toISOString(),
    };
  }

  // =========================================================================
  // Role CRUD
  // =========================================================================

  listRoles(serverId: string): ServerRole[] {
    const rows = this.db
      .select()
      .from(serverRoles)
      .where(eq(serverRoles.serverId, serverId))
      .all();
    return rows.map(row => this.toRole(row)).sort((a, b) => a.position - b.position);
  }

  getRole(roleId: string): ServerRole | null {
    const row = this.db
      .select()
      .from(serverRoles)
      .where(eq(serverRoles.id, roleId))
      .get();
    return row ? this.toRole(row) : null;
  }

  getEveryoneRole(serverId: string): ServerRole | null {
    const row = this.db
      .select()
      .from(serverRoles)
      .where(and(
        eq(serverRoles.serverId, serverId),
        eq(serverRoles.isEveryone, true),
      ))
      .get();
    return row ? this.toRole(row) : null;
  }

  createRole(serverId: string, input: CreateRoleInput): ServerRole {
    const id = ids.role();
    const now = new Date();

    this.db.insert(serverRoles).values({
      id,
      serverId,
      name: input.name,
      color: input.color || null,
      position: input.position ?? 0,
      permissions: JSON.stringify(input.permissions ?? {}),
      isEveryone: false,
      createdAt: now,
      updatedAt: now,
    }).run();

    const row = this.db.select().from(serverRoles).where(eq(serverRoles.id, id)).get();
    if (!row) throw new Error(`Failed to create role: ${id} not found after insert`);
    // New role has no assignments yet, but fire anyway — cheap, simpler.
    this.notifyAdminChange();
    return this.toRole(row);
  }

  updateRole(roleId: string, input: UpdateRoleInput): ServerRole | null {
    const existing = this.db.select().from(serverRoles).where(eq(serverRoles.id, roleId)).get();
    if (!existing) return null;

    // Refuse to grant administrator on @everyone.
    //
    // The runtime permission resolver treats administrator=true as a full
    // permission grant regardless of which role holds it, so flipping this on
    // @everyone effectively makes every workspace user a full admin — which
    // is unsafe and also invisible to the BE admin mirror (computeAdminSet
    // reads user_roles assignments, and @everyone has no explicit rows).
    // Reject early so the runtime model and the BE mirror can't diverge.
    if (existing.isEveryone && input.permissions?.administrator === true) {
      throw new Error('Cannot grant administrator permission to the @everyone role');
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (input.name !== undefined) updates.name = input.name;
    if (input.color !== undefined) updates.color = input.color;
    if (input.position !== undefined) updates.position = input.position;
    if (input.permissions !== undefined) updates.permissions = JSON.stringify(input.permissions);

    this.db.update(serverRoles).set(updates).where(eq(serverRoles.id, roleId)).run();

    const row = this.db.select().from(serverRoles).where(eq(serverRoles.id, roleId)).get();
    if (!row) return null;
    // Any update may have toggled the administrator flag — push.
    this.notifyAdminChange();
    return this.toRole(row);
  }

  deleteRole(roleId: string): boolean {
    const existing = this.db.select().from(serverRoles).where(eq(serverRoles.id, roleId)).get();
    if (!existing) return false;
    if (existing.isEveryone) throw new Error('Cannot delete the @everyone role');

    // Cascade: user_roles and channel_role_overrides are FK-cascade
    this.db.delete(serverRoles).where(eq(serverRoles.id, roleId)).run();
    this.notifyAdminChange();
    return true;
  }

  reorderRoles(serverId: string, roleIds: string[]): void {
    for (let i = 0; i < roleIds.length; i++) {
      this.db.update(serverRoles)
        .set({ position: i, updatedAt: new Date() })
        .where(and(eq(serverRoles.id, roleIds[i]), eq(serverRoles.serverId, serverId)))
        .run();
    }
    // The order is mirrored too (the widget's Roles page lists by it).
    this.notifyAdminChange();
  }

  // =========================================================================
  // User-Role Assignment
  // =========================================================================

  getUserRoles(serverId: string, userId: string): ServerRole[] {
    const assignments = this.db
      .select()
      .from(userRoles)
      .where(and(eq(userRoles.serverId, serverId), eq(userRoles.userId, userId)))
      .all();

    const roles: ServerRole[] = [];
    for (const a of assignments) {
      const role = this.getRole(a.roleId);
      if (role) roles.push(role);
    }
    return roles.sort((a, b) => a.position - b.position);
  }

  getAllUserRoleAssignments(serverId: string): { userId: string; roleId: string }[] {
    const rows = this.db
      .select()
      .from(userRoles)
      .where(eq(userRoles.serverId, serverId))
      .all();
    return rows.map(r => ({ userId: r.userId, roleId: r.roleId }));
  }

  assignRole(serverId: string, userId: string, roleId: string): UserRoleAssignment {
    // Check for existing assignment
    const existing = this.db
      .select()
      .from(userRoles)
      .where(and(
        eq(userRoles.serverId, serverId),
        eq(userRoles.userId, userId),
        eq(userRoles.roleId, roleId),
      ))
      .get();
    if (existing) return this.toAssignment(existing);

    const id = ids.userRole();
    const now = new Date();

    this.db.insert(userRoles).values({
      id,
      serverId,
      userId,
      roleId,
      assignedAt: now,
    }).run();

    const row = this.db.select().from(userRoles).where(eq(userRoles.id, id)).get();
    if (!row) throw new Error(`Failed to assign role: ${id} not found after insert`);
    this.notifyAdminChange();
    return this.toAssignment(row);
  }

  unassignRole(serverId: string, userId: string, roleId: string): boolean {
    const existing = this.db
      .select()
      .from(userRoles)
      .where(and(
        eq(userRoles.serverId, serverId),
        eq(userRoles.userId, userId),
        eq(userRoles.roleId, roleId),
      ))
      .get();
    if (!existing) return false;

    this.db.delete(userRoles).where(eq(userRoles.id, existing.id)).run();
    this.notifyAdminChange();
    return true;
  }

  removeAllUserRoles(serverId: string, userId: string): number {
    const assignments = this.db
      .select()
      .from(userRoles)
      .where(and(eq(userRoles.serverId, serverId), eq(userRoles.userId, userId)))
      .all();

    if (assignments.length === 0) return 0;

    this.db.delete(userRoles)
      .where(and(eq(userRoles.serverId, serverId), eq(userRoles.userId, userId)))
      .run();

    this.notifyAdminChange();
    return assignments.length;
  }

  // =========================================================================
  // Pending grants (roles given to an invited email before they sign in)
  // =========================================================================

  /** Every role granted ahead of time, by invited email. Holds invitees' emails: manage_roles only. */
  listPendingRoleGrants(serverId: string): PendingRoleGrant[] {
    return this.db
      .select({ email: pendingRoleGrants.email, roleId: pendingRoleGrants.roleId })
      .from(pendingRoleGrants)
      .where(eq(pendingRoleGrants.serverId, serverId))
      .all();
  }

  /**
   * Give `roleId` to whoever signs in with `email`. Idempotent. Refuses the
   * @everyone role (everyone holds it already) and roles of another server.
   */
  grantPendingRole(serverId: string, email: string, roleId: string): void {
    const normalized = normalizeGrantEmail(email);
    const role = this.getRole(roleId);
    if (!role || role.serverId !== serverId) throw new Error('Role not found');
    if (role.isEveryone) throw new Error('Everyone already holds the @everyone role');
    this.db.insert(pendingRoleGrants)
      .values({ serverId, email: normalized, roleId, grantedAt: new Date() })
      .onConflictDoNothing()
      .run();
  }

  revokePendingRole(serverId: string, email: string, roleId: string): boolean {
    const result = this.db.delete(pendingRoleGrants)
      .where(and(
        eq(pendingRoleGrants.serverId, serverId),
        eq(pendingRoleGrants.email, normalizeGrantEmail(email)),
        eq(pendingRoleGrants.roleId, roleId),
      ))
      .run();
    return result.changes > 0;
  }

  /** Drop every grant waiting on `email` (its invite was cancelled). Returns how many. */
  clearPendingRoles(serverId: string, email: string): number {
    return this.db.delete(pendingRoleGrants)
      .where(and(
        eq(pendingRoleGrants.serverId, serverId),
        eq(pendingRoleGrants.email, normalizeGrantEmail(email)),
      ))
      .run().changes;
  }

  /**
   * Turn the grants waiting on `email` into real role assignments for
   * `userId`, and drop them. Called on every successful sign-in whose session
   * carries a BE-attested email (the BE refuses sessions to accounts whose
   * email is unproven), so the invitee holds their roles from their first
   * request on. Returns the role ids newly assigned — empty when nothing was
   * waiting, which is the cheap common case (one primary-key prefix lookup).
   */
  redeemPendingRoleGrants(serverId: string, userId: string, email: string): string[] {
    const normalized = normalizeGrantEmail(email);
    const assigned = this.db.transaction((tx) => {
      const grants = tx
        .select({ roleId: pendingRoleGrants.roleId })
        .from(pendingRoleGrants)
        .where(and(eq(pendingRoleGrants.serverId, serverId), eq(pendingRoleGrants.email, normalized)))
        .all();
      if (grants.length === 0) return [];

      const newlyAssigned: string[] = [];
      const now = new Date();
      for (const { roleId } of grants) {
        const inserted = tx.insert(userRoles)
          .values({ id: ids.userRole(), serverId, userId, roleId, assignedAt: now })
          .onConflictDoNothing()
          .run();
        if (inserted.changes > 0) newlyAssigned.push(roleId);
      }
      tx.delete(pendingRoleGrants)
        .where(and(eq(pendingRoleGrants.serverId, serverId), eq(pendingRoleGrants.email, normalized)))
        .run();
      return newlyAssigned;
    });
    if (assigned.length > 0) this.notifyAdminChange();
    return assigned;
  }

  getUsersWithRole(roleId: string): string[] {
    const rows = this.db
      .select()
      .from(userRoles)
      .where(eq(userRoles.roleId, roleId))
      .all();
    return rows.map(r => r.userId);
  }

  // =========================================================================
  // Channel Overrides
  // =========================================================================

  getChannelOverrides(channelId: string): ChannelRoleOverride[] {
    const rows = this.db
      .select()
      .from(channelRoleOverrides)
      .where(eq(channelRoleOverrides.channelId, channelId))
      .all();
    return rows.map(row => this.toOverride(row));
  }

  setChannelOverride(channelId: string, input: SetChannelOverrideInput): ChannelRoleOverride {
    // Upsert: delete existing, then insert
    const existing = this.db
      .select()
      .from(channelRoleOverrides)
      .where(and(
        eq(channelRoleOverrides.channelId, channelId),
        eq(channelRoleOverrides.roleId, input.roleId),
      ))
      .get();

    if (existing) {
      this.db.delete(channelRoleOverrides).where(eq(channelRoleOverrides.id, existing.id)).run();
    }

    const id = ids.channelOverride();
    const now = new Date();

    this.db.insert(channelRoleOverrides).values({
      id,
      channelId,
      roleId: input.roleId,
      allow: JSON.stringify(input.allow ?? {}),
      deny: JSON.stringify(input.deny ?? {}),
      createdAt: now,
    }).run();

    const row = this.db.select().from(channelRoleOverrides).where(eq(channelRoleOverrides.id, id)).get();
    if (!row) throw new Error(`Failed to set channel override: ${id} not found after insert`);
    return this.toOverride(row);
  }

  removeChannelOverride(channelId: string, roleId: string): boolean {
    const existing = this.db
      .select()
      .from(channelRoleOverrides)
      .where(and(
        eq(channelRoleOverrides.channelId, channelId),
        eq(channelRoleOverrides.roleId, roleId),
      ))
      .get();
    if (!existing) return false;

    this.db.delete(channelRoleOverrides).where(eq(channelRoleOverrides.id, existing.id)).run();
    return true;
  }

  // =========================================================================
  // Category Overrides
  // =========================================================================

  getCategoryOverrides(categoryId: string): CategoryRoleOverride[] {
    const rows = this.db
      .select()
      .from(categoryRoleOverrides)
      .where(eq(categoryRoleOverrides.categoryId, categoryId))
      .all();
    return rows.map(row => this.toCategoryOverride(row));
  }

  setCategoryOverride(categoryId: string, input: SetCategoryOverrideInput): CategoryRoleOverride {
    const existing = this.db
      .select()
      .from(categoryRoleOverrides)
      .where(and(
        eq(categoryRoleOverrides.categoryId, categoryId),
        eq(categoryRoleOverrides.roleId, input.roleId),
      ))
      .get();

    if (existing) {
      this.db.delete(categoryRoleOverrides).where(eq(categoryRoleOverrides.id, existing.id)).run();
    }

    const id = ids.categoryOverride();
    const now = new Date();

    this.db.insert(categoryRoleOverrides).values({
      id,
      categoryId,
      roleId: input.roleId,
      allow: JSON.stringify(input.allow ?? {}),
      deny: JSON.stringify(input.deny ?? {}),
      createdAt: now,
    }).run();

    const row = this.db.select().from(categoryRoleOverrides).where(eq(categoryRoleOverrides.id, id)).get();
    if (!row) throw new Error(`Failed to set category override: ${id} not found after insert`);
    return this.toCategoryOverride(row);
  }

  removeCategoryOverride(categoryId: string, roleId: string): boolean {
    const existing = this.db
      .select()
      .from(categoryRoleOverrides)
      .where(and(
        eq(categoryRoleOverrides.categoryId, categoryId),
        eq(categoryRoleOverrides.roleId, roleId),
      ))
      .get();
    if (!existing) return false;

    this.db.delete(categoryRoleOverrides).where(eq(categoryRoleOverrides.id, existing.id)).run();
    return true;
  }

  // =========================================================================
  // Agent Overrides
  // =========================================================================

  getAgentOverrides(agentId: string): AgentRoleOverride[] {
    const rows = this.db
      .select()
      .from(agentRoleOverrides)
      .where(eq(agentRoleOverrides.agentId, agentId))
      .all();
    return rows.map(row => this.toAgentOverride(row));
  }

  setAgentOverride(agentId: string, input: SetAgentOverrideInput): AgentRoleOverride {
    const existing = this.db
      .select()
      .from(agentRoleOverrides)
      .where(and(
        eq(agentRoleOverrides.agentId, agentId),
        eq(agentRoleOverrides.roleId, input.roleId),
      ))
      .get();

    if (existing) {
      this.db.delete(agentRoleOverrides).where(eq(agentRoleOverrides.id, existing.id)).run();
    }

    const id = ids.agentOverride();
    const now = new Date();

    this.db.insert(agentRoleOverrides).values({
      id,
      agentId,
      roleId: input.roleId,
      allow: JSON.stringify(input.allow ?? {}),
      deny: JSON.stringify(input.deny ?? {}),
      createdAt: now,
    }).run();

    const row = this.db.select().from(agentRoleOverrides).where(eq(agentRoleOverrides.id, id)).get();
    if (!row) throw new Error(`Failed to set agent override: ${id} not found after insert`);
    return this.toAgentOverride(row);
  }

  removeAgentOverride(agentId: string, roleId: string): boolean {
    const existing = this.db
      .select()
      .from(agentRoleOverrides)
      .where(and(
        eq(agentRoleOverrides.agentId, agentId),
        eq(agentRoleOverrides.roleId, roleId),
      ))
      .get();
    if (!existing) return false;

    this.db.delete(agentRoleOverrides).where(eq(agentRoleOverrides.id, existing.id)).run();
    return true;
  }

  // =========================================================================
  // Project Overrides
  // =========================================================================

  getProjectOverrides(projectId: string): ProjectRoleOverride[] {
    const rows = this.db
      .select()
      .from(projectRoleOverrides)
      .where(eq(projectRoleOverrides.projectId, projectId))
      .all();
    return rows.map(row => this.toProjectOverride(row));
  }

  setProjectOverride(projectId: string, input: SetProjectOverrideInput): ProjectRoleOverride {
    const existing = this.db
      .select()
      .from(projectRoleOverrides)
      .where(and(
        eq(projectRoleOverrides.projectId, projectId),
        eq(projectRoleOverrides.roleId, input.roleId),
      ))
      .get();

    if (existing) {
      this.db.delete(projectRoleOverrides).where(eq(projectRoleOverrides.id, existing.id)).run();
    }

    const id = ids.tankOverride();
    const now = new Date();

    this.db.insert(projectRoleOverrides).values({
      id,
      projectId,
      roleId: input.roleId,
      allow: JSON.stringify(input.allow ?? {}),
      deny: JSON.stringify(input.deny ?? {}),
      createdAt: now,
    }).run();

    const row = this.db.select().from(projectRoleOverrides).where(eq(projectRoleOverrides.id, id)).get();
    if (!row) throw new Error(`Failed to set project override: ${id} not found after insert`);
    return this.toProjectOverride(row);
  }

  removeProjectOverride(projectId: string, roleId: string): boolean {
    const existing = this.db
      .select()
      .from(projectRoleOverrides)
      .where(and(
        eq(projectRoleOverrides.projectId, projectId),
        eq(projectRoleOverrides.roleId, roleId),
      ))
      .get();
    if (!existing) return false;

    this.db.delete(projectRoleOverrides).where(eq(projectRoleOverrides.id, existing.id)).run();
    return true;
  }

  // =========================================================================
  // Permission Resolution
  // =========================================================================

  /**
   * 3-tier permission resolution: base role → category overrides → entity overrides
   */
  /**
   * How a channel or agent id stands for a member (services/privacy/JobPrivacy.ts accessOf: a private browser job is its
   * member's alone, or readable by the team when they shared it). Set once at boot.
   */
  private privateAccess: ((resourceId: string, userId: string) => 'all' | 'read' | 'none') | null = null;

  setPrivateAccess(fn: (resourceId: string, userId: string) => 'all' | 'read' | 'none'): void {
    this.privateAccess = fn;
  }

  private jobPeople: JobPeopleLookup | null = null;

  setJobPeople(lookup: JobPeopleLookup): void {
    this.jobPeople = lookup;
  }

  /** Whether `userId` is one of the people the job behind `resourceId` (its channel / agent id) is the job of. */
  isJobPerson(resourceId: string | null | undefined, userId: string | null | undefined): boolean {
    if (!resourceId || !userId || !this.jobPeople) return false;
    return isOneOf(this.jobPeople.ofChannel(resourceId), userId);
  }

  /**
   * The roles' answer on a job's channel, plus what the job itself gives: everything to its own people, opening it to
   * anyone whose roles say "See everyone's jobs". A channel that backs no job is the roles' alone.
   */
  private withJobGrants(perms: PermissionSet, userId: string, people: JobPeople | null | undefined): PermissionSet {
    if (!people) return perms;
    if (isOneOf(people, userId)) return grant(perms, JOB_PEOPLE_FLAGS);
    if (perms.view_jobs === true) return grant(perms, JOB_READER_FLAGS);
    return perms;
  }

  private jobGrants(resourceId: string, userId: string, perms: PermissionSet): PermissionSet {
    return this.withJobGrants(perms, userId, resourceId && this.jobPeople ? this.jobPeople.ofChannel(resourceId) : null);
  }

  /** The channel a chat message was posted in (ChannelService.getChatMessageMeta). Set once at boot. */
  private messageChannel: ((messageId: string) => string | null) | null = null;

  setMessageChannel(fn: (messageId: string) => string | null): void {
    this.messageChannel = fn;
  }

  /**
   * The channel of chat message `messageId`, when `userId` holds `permission` there (a private job's channel through
   * the same rule as every channel check); null otherwise, and null for a message that does not exist: the two are
   * one answer, so a refusal never tells whether a message id exists.
   */
  messageChannelWithPermission(serverId: string, userId: string, messageId: string, permission: PermissionFlag, isOwner?: boolean): string | null {
    const channelId = messageId && this.messageChannel ? this.messageChannel(messageId) : null;
    if (!channelId) return null;
    return this.hasPermission(serverId, userId, channelId, permission, isOwner) ? channelId : null;
  }

  private accessOf(resourceId: string, userId: string): 'all' | 'read' | 'none' {
    return resourceId && this.privateAccess ? this.privateAccess(resourceId, userId) : 'all';
  }

  /**
   * How any id of a job's content (job, channel / agent, terminal session) stands for a member, privacy alone: 'all'
   * (theirs, or nobody's private job), 'read' (another member's private job they shared), 'none'. No member (`null`:
   * RunHQ itself, an unauthenticated caller) is never a private job's member.
   */
  privateAccessOf(resourceId: string | null | undefined, userId: string | null | undefined): 'all' | 'read' | 'none' {
    if (!resourceId || !this.privateAccess) return 'all';
    return this.privateAccess(resourceId, userId ?? '');
  }

  /**
   * Another member's browser job grants only what reading it needs (never sending, steering, managing or deleting):
   * checked BEFORE the owner's and an administrator's bypass, which must not reach into a member's own browser session.
   * `stopping`: the caller only stops what runs there (the safe direction): a member who may read it keeps the rights
   * the team's roles give them for that. A job they may not read at all grants nothing.
   */
  private withPrivacy(resourceId: string, userId: string, resolve: () => PermissionSet, opts: { stopping?: boolean } = {}): PermissionSet {
    const access = this.accessOf(resourceId, userId);
    if (access === 'none') return {};
    const perms = resolve();
    if (access === 'all' || opts.stopping) return perms;
    const read: PermissionSet = {};
    for (const flag of READ_ONLY_FLAGS) if (perms[flag] === true || perms.administrator === true) read[flag] = true;
    return read;
  }

  /**
   * Whether `userId` holds `permission` on a channel to STOP what runs there (a Stop button): the team's roles decide,
   * and another member's browser job does not take the right away (JobPrivacy.canStop: stopping is the safe direction).
   */
  hasPermissionToStop(serverId: string, userId: string, channelId: string, permission: PermissionFlag, isOwner?: boolean): boolean {
    return this.withPrivacy(channelId, userId, () => this.resolveTeamPermissions(serverId, userId, channelId, isOwner), { stopping: true })[permission] === true;
  }

  /** {@link hasPermissionToStop}, on an agent. */
  hasAgentPermissionToStop(serverId: string, userId: string, agentId: string, permission: PermissionFlag, isOwner?: boolean, categoryId?: string | null): boolean {
    return this.withPrivacy(agentId, userId, () => this.resolveTeamAgentPermissions(serverId, userId, agentId, categoryId, isOwner), { stopping: true })[permission] === true;
  }

  resolvePermissions(
    serverId: string,
    userId: string,
    channelId: string,
    isOwner?: boolean,
    categoryId?: string | null,
  ): PermissionSet {
    // 0. Another member's browser job: reading only, the owner included.
    return this.withPrivacy(channelId, userId, () => this.resolveTeamPermissions(serverId, userId, channelId, isOwner, categoryId));
  }

  private resolveTeamPermissions(
    serverId: string,
    userId: string,
    channelId: string,
    isOwner?: boolean,
    categoryId?: string | null,
  ): PermissionSet {
    // 1. Cloud owner bypass (only owner gets god-mode)
    if (isOwner) return { ...ALL_PERMISSIONS };

    // 2. Get @everyone role + user's assigned roles
    const everyoneRole = this.getEveryoneRole(serverId);
    const assignedRoles = this.getUserRoles(serverId, userId);
    const allRoles = everyoneRole ? [everyoneRole, ...assignedRoles] : assignedRoles;
    const roleIds = new Set(allRoles.map(r => r.id));

    // 3. Base permissions = union of all role permissions
    const base: PermissionSet = {};
    for (const role of allRoles) {
      for (const [perm, val] of Object.entries(role.permissions)) {
        if (val) base[perm as PermissionFlag] = true;
      }
    }

    // 3b. Administrator bypass — grants all permissions, skips overrides
    if (base.administrator === true) return { ...ALL_PERMISSIONS };

    // 4. Apply category overrides (tier 2)
    let result: PermissionSet = { ...base };
    if (categoryId) {
      const catOverrides = this.getCategoryOverrides(categoryId);
      const catAllow: PermissionSet = {};
      const catDeny: PermissionSet = {};
      for (const ov of catOverrides) {
        if (!roleIds.has(ov.roleId)) continue;
        for (const [p, v] of Object.entries(ov.allow)) {
          if (v) catAllow[p as PermissionFlag] = true;
        }
        for (const [p, v] of Object.entries(ov.deny)) {
          if (v) catDeny[p as PermissionFlag] = true;
        }
      }
      result = { ...result, ...catAllow };
      for (const [p, v] of Object.entries(catDeny)) {
        if (v) result[p as PermissionFlag] = false;
      }
    }

    // 5. Apply channel overrides (tier 3)
    const overrides = this.getChannelOverrides(channelId);
    const channelAllow: PermissionSet = {};
    const channelDeny: PermissionSet = {};

    for (const ov of overrides) {
      if (!roleIds.has(ov.roleId)) continue;
      for (const [p, v] of Object.entries(ov.allow)) {
        if (v) channelAllow[p as PermissionFlag] = true;
      }
      for (const [p, v] of Object.entries(ov.deny)) {
        if (v) channelDeny[p as PermissionFlag] = true;
      }
    }

    // 6. Merge: result + allows, then denies win
    result = { ...result, ...channelAllow };
    for (const [p, v] of Object.entries(channelDeny)) {
      if (v) result[p as PermissionFlag] = false;
    }

    // 7. Private channel: view_channel needs explicit override allow
    //    Exception: users with manage_channel bypass this (e.g. Admin role)
    const channel = this.db.select().from(chatChannels).where(eq(chatChannels.id, channelId)).get();
    if (channel?.isPrivate && !base.manage_channel) {
      const hasViewOverride = overrides.some(o =>
        roleIds.has(o.roleId) && o.allow.view_channel === true
      );
      if (!hasViewOverride) result.view_channel = false;
    }

    // 8. A job's channel: what the job itself gives (its own people; "See everyone's jobs").
    return this.jobGrants(channelId, userId, result);
  }

  /**
   * Resolve agent-specific permissions with 3-tier cascade
   */
  /**
   * A viewer's server-level grants, resolved once: every per-agent answer
   * starts from these and differs only by category/agent overrides.
   * `all` short-circuits (cloud owner, or a role with administrator).
   */
  private viewerGrants(serverId: string, userId: string, isOwner?: boolean): { all: true } | { all: false; base: PermissionSet; roleIds: Set<string> } {
    if (isOwner) return { all: true };
    const everyoneRole = this.getEveryoneRole(serverId);
    const assignedRoles = this.getUserRoles(serverId, userId);
    const allRoles = everyoneRole ? [everyoneRole, ...assignedRoles] : assignedRoles;
    const base: PermissionSet = {};
    for (const role of allRoles) {
      for (const [perm, val] of Object.entries(role.permissions)) {
        if (val) base[perm as PermissionFlag] = true;
      }
    }
    if (base.administrator === true) return { all: true };
    return { all: false, base, roleIds: new Set(allRoles.map(r => r.id)) };
  }

  /** Category overrides, then agent overrides, each allow-then-deny; manage_agent keeps view_agent. */
  private applyAgentOverrides(
    grants: { base: PermissionSet; roleIds: Set<string> },
    catOverrides: CategoryRoleOverride[],
    agentOverrides: AgentRoleOverride[],
  ): PermissionSet {
    let result: PermissionSet = { ...grants.base };
    for (const overrides of [catOverrides, agentOverrides]) {
      const allow: PermissionSet = {};
      const deny: PermissionSet = {};
      for (const ov of overrides) {
        if (!grants.roleIds.has(ov.roleId)) continue;
        for (const [p, v] of Object.entries(ov.allow)) {
          if (v) allow[p as PermissionFlag] = true;
        }
        for (const [p, v] of Object.entries(ov.deny)) {
          if (v) deny[p as PermissionFlag] = true;
        }
      }
      result = { ...result, ...allow };
      for (const [p, v] of Object.entries(deny)) {
        if (v) result[p as PermissionFlag] = false;
      }
    }
    // Users with manage_agent always retain view_agent (similar to manage_channel for private channels)
    if (grants.base.manage_agent) {
      result.view_agent = true;
    }
    return result;
  }

  resolveAgentPermissions(
    serverId: string,
    userId: string,
    agentId: string,
    categoryId?: string | null,
    isOwner?: boolean,
  ): PermissionSet {
    return this.withPrivacy(agentId, userId, () => this.resolveTeamAgentPermissions(serverId, userId, agentId, categoryId, isOwner));
  }

  private resolveTeamAgentPermissions(serverId: string, userId: string, agentId: string, categoryId?: string | null, isOwner?: boolean): PermissionSet {
    const grants = this.viewerGrants(serverId, userId, isOwner);
    if (grants.all) return { ...ALL_PERMISSIONS };
    return this.jobGrants(agentId, userId, this.applyAgentOverrides(
      grants,
      categoryId ? this.getCategoryOverrides(categoryId) : [],
      this.getAgentOverrides(agentId),
    ));
  }

  hasPermission(
    serverId: string,
    userId: string,
    channelId: string,
    permission: PermissionFlag,
    isOwner?: boolean,
  ): boolean {
    const perms = this.resolvePermissions(serverId, userId, channelId, isOwner);
    return perms[permission] === true;
  }

  /** Check a server-level permission (base roles only, no channel/agent overrides) */
  hasServerPermission(
    serverId: string,
    userId: string,
    permission: PermissionFlag,
  ): boolean {
    const everyoneRole = this.getEveryoneRole(serverId);
    const assignedRoles = this.getUserRoles(serverId, userId);
    const allRoles = everyoneRole ? [everyoneRole, ...assignedRoles] : assignedRoles;

    const base: PermissionSet = {};
    for (const role of allRoles) {
      for (const [perm, val] of Object.entries(role.permissions)) {
        if (val) base[perm as PermissionFlag] = true;
      }
    }

    if (base.administrator === true) return true;
    return base[permission] === true;
  }

  filterVisibleChannels(
    serverId: string,
    userId: string,
    channels: ChatChannel[],
    isOwner?: boolean,
  ): ChatChannel[] {
    // Cloud owner sees everything, except another member's own (private job) channels.
    if (isOwner) return channels.filter(ch => this.accessOf(ch.id, userId) !== 'none');

    return channels.filter(ch => {
      if (this.accessOf(ch.id, userId) === 'none') return false;
      // Public channels visible to everyone
      if (!ch.isPrivate) return true;
      // Private channels need view_channel permission
      return this.hasPermission(serverId, userId, ch.id, 'view_channel', isOwner);
    });
  }

  hasAgentPermission(
    serverId: string,
    userId: string,
    agentId: string,
    permission: PermissionFlag,
    isOwner?: boolean,
    categoryId?: string | null,
  ): boolean {
    const perms = this.resolveAgentPermissions(serverId, userId, agentId, categoryId, isOwner);
    return perms[permission] === true;
  }

  filterVisibleAgents(
    serverId: string,
    userId: string,
    agents: Agent[],
    isOwner?: boolean,
  ): Agent[] {
    if (isOwner) return agents.filter(a => this.accessOf(a.id, userId) !== 'none');
    // The viewer's grants once, the overrides for the whole batch in two
    // reads — not five statements per agent (~2,200 per /api/init on the
    // dogfood workspace, 210 ms of every init).
    const grants = this.viewerGrants(serverId, userId, isOwner);
    if (grants.all) return agents.filter(a => this.accessOf(a.id, userId) !== 'none');
    const categoryIds = [...new Set(agents.map(a => a.categoryId).filter((c): c is string => !!c))];
    const catOverrides = new Map<string, CategoryRoleOverride[]>();
    for (const row of this.categoryOverridesFor(categoryIds)) {
      const ov = this.toCategoryOverride(row);
      (catOverrides.get(ov.categoryId) ?? catOverrides.set(ov.categoryId, []).get(ov.categoryId)!).push(ov);
    }
    const agentOverrides = new Map<string, AgentRoleOverride[]>();
    for (const row of this.agentOverridesFor(agents.map(a => a.id))) {
      const ov = this.toAgentOverride(row);
      (agentOverrides.get(ov.agentId) ?? agentOverrides.set(ov.agentId, []).get(ov.agentId)!).push(ov);
    }
    const jobs = this.jobPeople?.ofChannels(agents.map(a => a.id)) ?? new Map<string, JobPeople>();
    return agents.filter(agent =>
      this.accessOf(agent.id, userId) !== 'none' &&
      this.withJobGrants(this.applyAgentOverrides(
        grants,
        agent.categoryId ? (catOverrides.get(agent.categoryId) ?? []) : [],
        agentOverrides.get(agent.id) ?? [],
      ), userId, jobs.get(agent.id)).view_agent === true,
    );
  }

  /** The override rows for a set of categories, in as few statements as SQLite's variable limit allows. */
  private categoryOverridesFor(categoryIds: string[]): CategoryRoleOverrideRow[] {
    const out: CategoryRoleOverrideRow[] = [];
    for (let i = 0; i < categoryIds.length; i += IN_CHUNK) {
      out.push(...this.db.select().from(categoryRoleOverrides).where(inArray(categoryRoleOverrides.categoryId, categoryIds.slice(i, i + IN_CHUNK))).all());
    }
    return out;
  }

  private agentOverridesFor(agentIds: string[]): AgentRoleOverrideRow[] {
    const out: AgentRoleOverrideRow[] = [];
    for (let i = 0; i < agentIds.length; i += IN_CHUNK) {
      out.push(...this.db.select().from(agentRoleOverrides).where(inArray(agentRoleOverrides.agentId, agentIds.slice(i, i + IN_CHUNK))).all());
    }
    return out;
  }

  filterVisibleUnifiedChannels(
    serverId: string,
    userId: string,
    channels: Channel[],
    isOwner?: boolean,
  ): Channel[] {
    if (isOwner) return channels.filter(ch => this.accessOf(ch.id, userId) !== 'none');

    return channels.filter(ch => {
      if (this.accessOf(ch.id, userId) === 'none') return false;
      if (!ch.isPrivate) return true;
      return this.hasPermission(serverId, userId, ch.id, 'view_channel', isOwner);
    });
  }

  // =========================================================================
  // Bootstrap
  // =========================================================================

  ensureDefaultRoles(serverId: string): void {
    const existing = this.getEveryoneRole(serverId);
    if (existing) return;

    const now = new Date();

    // Create @everyone role (position 0)
    const everyoneId = ids.role();
    this.db.insert(serverRoles).values({
      id: everyoneId,
      serverId,
      name: '@everyone',
      color: null,
      position: 0,
      permissions: JSON.stringify(DEFAULT_EVERYONE_PERMISSIONS),
      isEveryone: true,
      createdAt: now,
      updatedAt: now,
    }).run();

    console.log(`[Roles] Created default @everyone role for server ${serverId}: ${everyoneId}`);
  }

  /**
   * One-time data repair: if @everyone was ever saved with administrator=true
   * (pre-validation code path), silently demote. Leaving it would grant admin
   * to every workspace user at runtime while the BE admin mirror stays empty,
   * which is both a security surprise and a model-divergence bug.
   *
   * Idempotent — safe to call every boot.
   */
  sanitizeEveryoneRole(serverId: string): void {
    const everyone = this.getEveryoneRole(serverId);
    if (!everyone) return;
    if (everyone.permissions.administrator !== true) return;

    const next = { ...everyone.permissions, administrator: false };
    this.db
      .update(serverRoles)
      .set({
        permissions: JSON.stringify(next),
        updatedAt: new Date(),
      })
      .where(eq(serverRoles.id, everyone.id))
      .run();

    console.warn(
      `[Roles] Sanitized @everyone role for server ${serverId}: administrator flag was set, demoting. ` +
      `Users who relied on implicit admin via @everyone will need an explicit admin-role assignment.`,
    );

    // Admin mirror may have been empty before (computeAdminSet skips @everyone).
    // Fire the change hook so BE's mirror is recomputed and pushed.
    this.notifyAdminChange();
  }
}

function isOneOf(people: JobPeople | null, userId: string): boolean {
  return !!people && (people.ownerUserId === userId || people.startedByUserId === userId);
}

function grant(perms: PermissionSet, flags: PermissionFlag[]): PermissionSet {
  const out: PermissionSet = { ...perms };
  for (const flag of flags) out[flag] = true;
  return out;
}
