/**
 * Which RunHQ this app is.
 *
 *  - `cloud`: RunHQ as sold — the cloud API (console) owns accounts, the server
 *    list, billing and every paid module.
 *  - `community`: the open-source, self-hosted edition. No RunHQ cloud at all:
 *    the workspace server serves this app on its own origin, there is exactly
 *    one server, and accounts are the server's local accounts.
 *
 * Decided when the app is BUILT, never at runtime: the client's Vite config
 * defines `__RUNHQ_EDITION__` (`RUNHQ_EDITION=community`), and swaps the paid
 * modules for typed stubs (client/build-config/editionModules.ts), so a paid
 * feature is absent from a Community bundle rather than hidden in it. Hosts
 * that never define the constant (the mobile app's Metro, unit tests) are the
 * cloud edition.
 */

import type { InfoResponse, ServerEditionCapability, ServerEditionId } from '@runhq/server-protocol';

declare const __RUNHQ_EDITION__: string | undefined;

export type Edition = ServerEditionId;

/**
 * The edition this bundle was built as. Written so a bundler that defines the
 * constant folds it to a literal (and drops the other edition's branches).
 */
export const EDITION: Edition =
  typeof __RUNHQ_EDITION__ !== 'undefined' && __RUNHQ_EDITION__ === 'community' ? 'community' : 'cloud';

/** True in the Community build. */
export const IS_COMMUNITY: boolean = EDITION === 'community';

/**
 * What an edition can do — the server's `EditionCapability`
 * (server/src/edition/contracts.ts), served on `/info` as `capabilities`.
 */
export const COMMUNITY_CAPABILITIES = [
  'tickets',
  'workflows',
  'deployEnvironments',
  'prAudit',
  'autoMerge',
  'localAccounts',
  'byoModel',
] as const satisfies readonly ServerEditionCapability[];

/** Capabilities only RunHQ's cloud has; a Community server never reports them. */
export const CLOUD_ONLY_CAPABILITIES = [
  'cloudServers',
  'computers',
  'hostedAi',
  'widget',
  'paidModules',
  'publicPorts',
  'mobilePush',
  'cloudDictation',
  'teamBrowser',
] as const satisfies readonly ServerEditionCapability[];

export type CommunityCapability = (typeof COMMUNITY_CAPABILITIES)[number];
export type CloudOnlyCapability = (typeof CLOUD_ONLY_CAPABILITIES)[number];
/** The protocol's `ServerEditionCapability`; the two lists above together name every one (checked below). */
export type EditionCapability = ServerEditionCapability;

// Compile-time: a capability the protocol adds must be placed in one of the two lists.
type Unlisted = Exclude<ServerEditionCapability, CommunityCapability | CloudOnlyCapability>;
const _everyCapabilityListed: [Unlisted] extends [never] ? true : Unlisted = true;
void _everyCapabilityListed;

const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set<string>([...COMMUNITY_CAPABILITIES, ...CLOUD_ONLY_CAPABILITIES]);

export function isEditionCapability(value: unknown): value is EditionCapability {
  return typeof value === 'string' && KNOWN_CAPABILITIES.has(value);
}

/** What a server's `/info` says about its edition. */
export interface ServerEdition {
  edition: Edition;
  capabilities: ReadonlySet<EditionCapability>;
}

/**
 * Reads `{ edition, capabilities }` off a `/info` answer. A server that does
 * not say (one that predates editions) is a cloud server with no edition
 * capabilities of its own. Unknown capability names are dropped, so a newer
 * server can add one without this app offering what it does not know.
 */
export function serverEditionOf(info: Partial<Pick<InfoResponse, 'edition' | 'capabilities'>> | null | undefined): ServerEdition {
  // Typed as the protocol says, read as untrusted JSON: a server is another program.
  const body = (info && typeof info === 'object' ? info : {}) as { edition?: unknown; capabilities?: unknown };
  const edition: Edition = body.edition === 'community' ? 'community' : 'cloud';
  const caps = Array.isArray(body.capabilities) ? body.capabilities.filter(isEditionCapability) : [];
  // A Community server is never trusted to switch on a cloud-only capability:
  // the code for it is not in a Community bundle anyway.
  const allowed = edition === 'community'
    ? caps.filter((c): c is CommunityCapability => (COMMUNITY_CAPABILITIES as readonly string[]).includes(c))
    : caps;
  return { edition, capabilities: new Set(allowed) };
}
