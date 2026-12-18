/**
 * Community edition stand-in for `@/components/cloudAccount` (client/build-config/edition.ts).
 * Credit and the admin console are RunHQ cloud's: a Community account has
 * neither, so there is no balance to read and no console to open.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
export function useCreditBalanceOnConnect(_isConnected: boolean, _serverId: string | null | undefined): void {}

export const openAdminConsoleTab: (() => void) | null = null;
