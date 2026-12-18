/**
 * The blocked screen's "Try again".
 *
 * Re-asks RunHQ whether this address may use the session (`checkAuth`, which
 * refreshes through `authedFetch` when the access token lapsed meanwhile).
 * Refused again ⇒ the block stays up with whatever the new refusal said. Let
 * through ⇒ the block clears, and every flow that stopped on it (the workspace
 * socket's reconnect loop, the workspace page's connect) resumes on its own by
 * watching `useNetworkBlockStore`.
 *
 * The workspace machine checks the address separately and can still refuse
 * (an IPv6 address the allowlist does not cover); when it does, its refusal
 * puts the screen straight back.
 */
import { useAuthStore } from '../stores/authStore';
import { useNetworkBlockStore } from '../stores/networkBlockStore';

/** Resolves true when the address got through, false when it was refused again. */
export async function retryNetworkAccess(): Promise<boolean> {
  const before = useNetworkBlockStore.getState().reports;
  if (useAuthStore.getState().token) {
    await useAuthStore.getState().checkAuth();
  }
  if (useNetworkBlockStore.getState().reports !== before) return false;
  useNetworkBlockStore.getState().clear();
  return true;
}
