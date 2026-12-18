/**
 * What each machine tier is billed, per region, as the cloud BE prices it
 * (`GET /api/billing/machine-rates`, read by hooks/useMachineRates), and the
 * lookup every machine-size picker reads a tier's price with.
 */

/** A tier's billed prices in one region: the machine per running hour, its disk per hour it exists. */
export interface MachineRate {
  runningCentsPerHour: number;
  diskGb: number;
  diskCentsPerHour: number;
}

/** Billed machine prices, by region then tier. */
export type MachineRates = Record<string, Record<string, MachineRate>>;

/** A tier's prices in a region; undefined while loading or for an unpriced pair. */
export function machineRate(rates: MachineRates | null, region: string | null | undefined, tierKey: string | null | undefined): MachineRate | undefined {
  if (!rates || !region || !tierKey) return undefined;
  return rates[region]?.[tierKey];
}
