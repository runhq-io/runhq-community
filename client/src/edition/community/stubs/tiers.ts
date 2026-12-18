/**
 * Community edition stand-in for `@/config/tiers` (client/build-config/edition.ts).
 * The machine tiers are the sizes RunHQ cloud provisions a server's machine
 * in. A Community server runs on its owner's own computer, so there is no tier
 * to pick or to label: the catalogue is empty.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */

export interface TierDef {
  tierKey: string;
  provider: string;
  cpuKind: 'shared' | 'performance';
  group: string;
  cpus: number;
  ram: string;
  storage: string;
  recommended?: boolean;
  hidden?: boolean;
}

export const TIERS: TierDef[] = [];

export const SELECTABLE_TIERS: TierDef[] = [];

export function formatPrice(centsPerHour: number): string {
  return `$${(centsPerHour / 100).toFixed(2)}/hr`;
}

/** A disk's price per month, from its hourly rate ("$13.50/mo"). */
export function formatDiskMonthly(centsPerHour: number): string {
  return `$${(centsPerHour * 730 / 100).toFixed(2)}/mo`;
}
