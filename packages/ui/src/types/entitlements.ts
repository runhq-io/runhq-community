/**
 * What a plan lets someone do — the RunHQ cloud API's answers. The clients render from these; the API's gates
 * still decide, and their refusals still carry their codes.
 */

/** Plan ids the API knows. */
export type PlanId = 'free' | 'solo' | 'starter' | 'pro' | 'team';

/** One plan's entitlements, as the API's gates read them. */
export interface PlanEntitlements {
  /** Workspaces on RunHQ's machines. */
  cloudServers: boolean;
  /** Workspaces on the owner's own computers. */
  computers: boolean;
  maxComputerWorkspaces: number;
  /** People across the owner's servers, the owner included; null = no limit. */
  maxMembers: number | null;
  /** Who the widget serves. */
  widget: 'none' | 'team' | 'public';
  /** Anything on RunHQ's keys: RunHQ AI, the pool, dictation and voice on RunHQ's engines. */
  hostedAi: boolean;
  /** Sales & Support, Marketing, Analytics, Revenue, Errors. */
  paidModules: boolean;
  /** Ports and previews reachable by people who are not members. */
  publicPorts: boolean;
}

/** `GET /api/me/entitlements`: the caller's own plan. */
export interface EntitlementsAnswer {
  planId: PlanId;
  planName: string;
  /** Outside every plan limit: RunHQ staff, or a workspace on a cost-free provider. */
  unlimited: boolean;
  entitlements: PlanEntitlements;
}

/** `GET /api/servers/:id/entitlements`: the plan governing one workspace — its owner's. */
export interface WorkspaceEntitlementsAnswer extends EntitlementsAnswer {
  serverId: string;
  /** The caller owns the workspace: only they can change its plan. */
  isOwner: boolean;
  /** People the plan's `maxMembers` counts: the owner and their billable teammates. */
  teamSize: number;
}
