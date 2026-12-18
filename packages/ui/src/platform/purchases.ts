/**
 * What this app can offer the person using it: one capability set, merged
 * from three sources.
 *
 *  1. The BUILD. Whether this app sells anything: false only in RunHQ
 *     desktop's Mac App Store build, whose bridge carries `appStore`. There nothing is bought (App Store guideline
 *     3.1.1), so the UI shows no plan prices, checkout, top-up, card or
 *     billing-portal control and no "buy more" call to action, and the billing
 *     API refuses to start a purchase. Everywhere else (web, direct downloads,
 *     the Microsoft Store package) billing is unchanged. → `purchases`.
 *  2. The PLAN. What the plan in question entitles (the RunHQ cloud
 *     API's, served by `GET /api/me/entitlements` for the caller's own plan and
 *     `GET /api/servers/:id/entitlements` for a workspace's owner's plan;
 *     stores/entitlementsStore.ts). → `cloudServers`, `computers`, `team`,
 *     `widget`, `publicWidget`, `voice`, `hostedAi`, `paidModules`, `publicPorts`.
 *  3. The WORKSPACE. What the connected workspace server says it can do
 *     (its `/info` `serverAi`, stores/serverStatusStore.ts). → `serverAi`: the
 *     workspace has a model to run its own AI features on (RunHQ AI on a paid
 *     plan, or a coder sign-in on the computer — roadmap F2). Without one
 *     (RunHQ Free, nobody signed in to Claude Code or Codex there) the
 *     blocker row is `serverAiBlocker`'s.
 *
 * The API's gates still decide: this set only lets a screen offer what will
 * work, and say "Choose a plan" before a request is refused, never instead of
 * the refusal. An unknown plan (still loading, or an API older than the
 * entitlements routes) is `null` — render as before and let refusals speak.
 */
import { isMacAppStoreBuild } from './macAppStore';
import { IS_COMMUNITY } from '../edition/edition';
import type { ServerAiStatus } from '@runhq/server-protocol';
import type { EntitlementsAnswer, PlanEntitlements, WorkspaceEntitlementsAnswer } from '../types/entitlements';

export function purchasesInApp(): boolean {
  // The Community edition sells nothing either: it has no plans at all.
  return !IS_COMMUNITY && !isMacAppStoreBuild();
}

/** A capability a plan grants. */
export type PlanCapability =
  | 'cloudServers'
  | 'computers'
  | 'team'
  | 'widget'
  | 'publicWidget'
  | 'voice'
  | 'hostedAi'
  | 'paidModules'
  | 'publicPorts';

/** A capability the connected workspace reports (its `/info`). */
export type WorkspaceCapability = 'serverAi';

/** Everything the app may offer. */
export type Capability = 'purchases' | PlanCapability | WorkspaceCapability;

/** Which entitlement grants each plan capability. Voice runs on RunHQ AI (the `hostedAi` entitlement). */
const PLAN_GRANTS: Record<PlanCapability, (e: PlanEntitlements) => boolean> = {
  cloudServers: (e) => e.cloudServers,
  computers: (e) => e.computers,
  team: (e) => e.maxMembers === null || e.maxMembers > 1,
  widget: (e) => e.widget !== 'none',
  publicWidget: (e) => e.widget === 'public',
  voice: (e) => e.hostedAi,
  hostedAi: (e) => e.hostedAi,
  paidModules: (e) => e.paidModules,
  publicPorts: (e) => e.publicPorts,
};

const PLAN_CAPABILITIES = Object.keys(PLAN_GRANTS) as PlanCapability[];

/**
 * The capability set for a plan, in this build, on this workspace. Null while
 * the plan is unknown. `workspace`: the workspace's own capabilities; absent
 * from a workspace that reports none, which then keeps `serverAi` (the state
 * before the workspace could say otherwise).
 */
export function capabilitiesOf(
  plan: EntitlementsAnswer | null | undefined,
  workspace?: readonly WorkspaceCapability[],
): ReadonlySet<Capability> | null {
  if (IS_COMMUNITY) return communityCapabilities(workspace);
  if (!plan) return null;
  const caps = new Set<Capability>();
  if (purchasesInApp()) caps.add('purchases');
  for (const cap of PLAN_CAPABILITIES) {
    if (plan.unlimited || PLAN_GRANTS[cap](plan.entitlements)) caps.add(cap);
  }
  if (!workspace || workspace.includes('serverAi')) caps.add('serverAi');
  return caps;
}

/**
 * The Community edition's set: no plan, so no plan decides it. Local accounts
 * are its team (`team`); everything a plan sells is RunHQ cloud's and absent
 * from the build. The workspace's own `serverAi` counts as everywhere.
 */
export const COMMUNITY_PLAN_CAPABILITIES: readonly PlanCapability[] = ['team'];

function communityCapabilities(workspace?: readonly WorkspaceCapability[]): ReadonlySet<Capability> {
  const caps = new Set<Capability>(COMMUNITY_PLAN_CAPABILITIES);
  if (!workspace || workspace.includes('serverAi')) caps.add('serverAi');
  return caps;
}

/** The workspace's own capabilities from its `/info` `serverAi`; undefined from a server that predates it. */
export function workspaceCapabilitiesOf(serverAi: ServerAiStatus | null | undefined): WorkspaceCapability[] | undefined {
  if (!serverAi) return undefined;
  return serverAi.provider === null ? [] : ['serverAi'];
}

/**
 * What stands between the workspace and its own AI features, or null:
 *   sign-in        nobody is signed in to Claude Code or Codex on the computer
 *                  and the plan has no RunHQ AI — the owner signs in there.
 * `ai_sign_in_required` (a 409 from project setup) is the same state.
 */
export type ServerAiBlocker = 'sign-in';

export const AI_SIGN_IN_REQUIRED_CODE = 'ai_sign_in_required' as const;
/** A coder sign-in control refused to someone other than the owner (server: http/routes/coderLogin.ts). */
export const OWNER_SIGN_IN_ONLY_CODE = 'owner_sign_in_only' as const;

export function serverAiBlocker(serverAi: ServerAiStatus | null | undefined): ServerAiBlocker | null {
  if (!serverAi || serverAi.provider !== null) return null;
  return 'sign-in';
}

/**
 * Whether this person may sign the workspace's coders in or out: everyone,
 * unless the server says only its owner may (`coderSignInOwnerOnly` — always on
 * a plan without RunHQ AI, where the sign-in on the computer is the owner's).
 */
export function maySignInCoders(serverAi: ServerAiStatus | null | undefined, isOwner: boolean): boolean {
  return isOwner || !serverAi?.coderSignInOwnerOnly;
}

/** The capability is known to be missing (never true while the set is unknown). */
export function missingCapability(caps: ReadonlySet<Capability> | null, capability: Capability): boolean {
  return caps !== null && !caps.has(capability);
}

/**
 * What a screen offers in place of a capability the plan lacks:
 *   choose-plan  the person can change the plan, here: one "Choose a plan" button
 *   owner        the plan is the workspace owner's: said, with nothing to press
 *   no-purchase  the person owns the plan, but this build sells nothing: said
 *   runhq-cloud  Community: it is RunHQ cloud's — one button to its sign-up
 *                (edition/upgradeLinks.ts)
 *   null         nothing is missing, or the plan is not known yet
 */
export type UpgradeOffer = 'choose-plan' | 'owner' | 'no-purchase' | 'runhq-cloud';

export function upgradeOffer(
  plan: EntitlementsAnswer | WorkspaceEntitlementsAnswer | null | undefined,
  capability: PlanCapability,
): UpgradeOffer | null {
  const caps = capabilitiesOf(plan);
  if (!caps || caps.has(capability)) return null;
  return upgradeOfferForRefusal(plan && 'isOwner' in plan ? plan.isOwner : true);
}

/** The same choice for a refusal already in hand (a `plan_required` / `plan_has_no_team` answer). */
export function upgradeOfferForRefusal(isOwner: boolean): UpgradeOffer {
  // Community: what is missing is RunHQ cloud itself (edition/upgradeLinks.ts).
  if (IS_COMMUNITY) return 'runhq-cloud';
  if (!isOwner) return 'owner';
  return purchasesInApp() ? 'choose-plan' : 'no-purchase';
}

/** The workspace owner's team has no room for anyone else. */
export function teamIsFull(plan: WorkspaceEntitlementsAnswer | null | undefined): boolean {
  if (!plan || plan.unlimited) return false;
  const { maxMembers } = plan.entitlements;
  return maxMembers !== null && plan.teamSize >= maxMembers;
}

/** The refusal codes a plan change answers. */
export const PLAN_REFUSAL_CODES = ['plan_required', 'plan_has_no_team', 'server_limit', 'plan_tier'] as const;
export type PlanRefusalCode = (typeof PLAN_REFUSAL_CODES)[number];

export function isPlanRefusalCode(code: unknown): code is PlanRefusalCode {
  return (PLAN_REFUSAL_CODES as readonly unknown[]).includes(code);
}

/** What the billing API answers when asked to start a purchase in a build that sells nothing. */
export const NO_PURCHASES_IN_APP = 'Purchases are not available in this app.';

/**
 * The backend writes its billing refusals for every client alike (the RunHQ
 * cloud API's AI gates and plan, credit and paid-feature checks): a plan's
 * monthly price, "Add credit or turn on auto-refill", "Upgrade to choose a
 * larger tier", "update your payment method", with a link to Settings ›
 * Billing. Coded refusals have their own
 * cards; these are the places that show such a sentence as it came. The
 * wording below is the backend's own vocabulary for them.
 */
const PURCHASE_WORDING =
  /settings\s*›\s*billing|settings\?section=billing|\$\d|\/\s?month\b|\bupgrade to\b|\badd (?:ai )?credit|auto-refill|\btop[ -]?up\b|payment method|past due|choose (?:a|one) plan|plan is required|\bbuy (?:more|credit|a plan)\b/i;

/** What the Mac App Store build says instead: what happened, with no price and nothing to buy. */
export const PURCHASE_REFUSAL_NOTICE = "This account's plan or AI credit doesn't cover this right now.";

/**
 * A message about to be shown, fit for this build: unchanged everywhere but
 * the Mac App Store build, where a sentence that prices or sells something
 * (guideline 3.1.1) becomes {@link PURCHASE_REFUSAL_NOTICE}.
 */
export function withoutPurchaseWording(text: string): string;
export function withoutPurchaseWording(text: string | null | undefined): string | null | undefined;
export function withoutPurchaseWording(text: string | null | undefined): string | null | undefined {
  if (!text || purchasesInApp()) return text;
  return PURCHASE_WORDING.test(text) ? PURCHASE_REFUSAL_NOTICE : text;
}
