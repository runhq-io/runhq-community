/**
 * Community edition stand-in for `@/pages/machineOfflineRefusal` (client/build-config/edition.ts).
 * A BYOD workspace runs on a member's computer through RunHQ cloud: a
 * Community server is never one, so no session refusal says its computer is
 * offline.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
export type ByodHostOs = 'mac' | 'windows' | 'linux';

export interface MachineOfflineRefusal {
  neverConnected: boolean;
  containerName: string | null;
  hostOs: ByodHostOs | null;
}

export function machineOfflineRefusal(
  _status: number,
  _body: Readonly<Record<string, unknown>> | null | undefined,
): MachineOfflineRefusal | null {
  return null;
}
