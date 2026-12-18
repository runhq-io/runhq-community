/**
 * Community edition stand-in for `@/hooks/useMachineRates` (client/build-config/edition.ts).
 * Machine prices are RunHQ cloud's billing: a Community server bills nothing,
 * so every machine-size picker shows sizes without prices.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
import type { MachineRates } from '@/lib/machineRates';

export { machineRate } from '@/lib/machineRates';

export function useMachineRates(): MachineRates | null {
  return null;
}
