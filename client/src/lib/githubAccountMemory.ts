/**
 * Remembers the last GitHub account (installation) the user picked, per
 * server, so pickers don't reset to "Select an account…" on every visit.
 *
 * localStorage-backed and deliberately forgiving: storage may be unavailable
 * (private mode, disabled) and values may be stale or garbage — both load and
 * save degrade to no-ops / null.
 */

const KEY_PREFIX = 'runhq.github.lastInstallationId';

function storageKey(serverKey: string): string {
  return `${KEY_PREFIX}:${serverKey}`;
}

export function loadLastInstallationId(serverKey: string | null): number | null {
  if (!serverKey) return null;
  try {
    const raw = window.localStorage.getItem(storageKey(serverKey));
    if (raw == null) return null;
    const id = Number(raw);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

export function saveLastInstallationId(serverKey: string | null, installationId: number): void {
  if (!serverKey || !Number.isSafeInteger(installationId) || installationId <= 0) return;
  try {
    window.localStorage.setItem(storageKey(serverKey), String(installationId));
  } catch {
    // Storage unavailable — account memory is a nicety, not a requirement.
  }
}
