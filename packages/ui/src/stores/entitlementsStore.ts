/**
 * The plans the app renders from (platform/purchases.ts): the signed-in
 * person's own, and each workspace's owner's — read from the API, held
 * briefly, re-read when stale.
 *
 * Held per signed-in user: a different account never sees the last one's plan.
 * A plan bought or cancelled elsewhere reaches the app within STALE_MS of the
 * next screen that asks; `refreshEntitlements()` re-reads at once (after a
 * checkout, or a refusal that says the plan changed).
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import type { EntitlementsAnswer, WorkspaceEntitlementsAnswer } from '../types/entitlements';
import { useAuthStore } from './authStore';

export const ENTITLEMENTS_STALE_MS = 30_000;

interface Held<T> {
  /** Null: the API has no answer (signed out, a failure, an older API). */
  answer: T | null;
  at: number;
}

interface EntitlementsState {
  /** Whose answers these are; a sign-in as someone else drops them. */
  userId: string | null;
  mine: Held<EntitlementsAnswer> | null;
  servers: Record<string, Held<WorkspaceEntitlementsAnswer>>;
}

export const useEntitlementsStore = create<EntitlementsState>()(() => ({ userId: null, mine: null, servers: {} }));

const inflight = new Map<string, Promise<unknown>>();

function currentUserId(): string | null {
  return useAuthStore.getState().user?.id ?? null;
}

/** Drop what another account's session left behind. */
function ownedByCurrentUser(): void {
  const userId = currentUserId();
  if (useEntitlementsStore.getState().userId !== userId) {
    useEntitlementsStore.setState({ userId, mine: null, servers: {} });
  }
}

const fresh = (held: Held<unknown> | null | undefined) => !!held && Date.now() - held.at < ENTITLEMENTS_STALE_MS;

/** Read the caller's own plan, unless a fresh answer is held (`force` re-reads). */
export function loadMyEntitlements(force = false): Promise<EntitlementsAnswer | null> {
  ownedByCurrentUser();
  const held = useEntitlementsStore.getState().mine;
  if (!force && fresh(held)) return Promise.resolve(held!.answer);
  const key = 'me';
  const running = inflight.get(key) as Promise<EntitlementsAnswer | null> | undefined;
  if (running) return running;
  const userId = currentUserId();
  const read = (window.server?.billing?.getEntitlements?.() ?? Promise.resolve(null))
    .catch(() => null)
    .then((answer) => {
      if (currentUserId() === userId) useEntitlementsStore.setState({ mine: { answer, at: Date.now() } });
      return answer;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, read);
  return read;
}

/** Read the plan governing `serverId` (its owner's), unless a fresh answer is held. */
export function loadServerEntitlements(serverId: string, force = false): Promise<WorkspaceEntitlementsAnswer | null> {
  ownedByCurrentUser();
  const held = useEntitlementsStore.getState().servers[serverId];
  if (!force && fresh(held)) return Promise.resolve(held!.answer);
  const key = `server:${serverId}`;
  const running = inflight.get(key) as Promise<WorkspaceEntitlementsAnswer | null> | undefined;
  if (running) return running;
  const userId = currentUserId();
  const read = (window.server?.billing?.getServerEntitlements?.(serverId) ?? Promise.resolve(null))
    .catch(() => null)
    .then((answer) => {
      if (currentUserId() === userId) {
        useEntitlementsStore.setState((s) => ({ servers: { ...s.servers, [serverId]: { answer, at: Date.now() } } }));
      }
      return answer;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, read);
  return read;
}

/** Re-read every plan held now: the plan may just have changed. */
export function refreshEntitlements(): void {
  const { mine, servers } = useEntitlementsStore.getState();
  if (mine) void loadMyEntitlements(true);
  for (const serverId of Object.keys(servers)) void loadServerEntitlements(serverId, true);
}

/** Test seam. */
export function resetEntitlementsForTests(): void {
  inflight.clear();
  useEntitlementsStore.setState({ userId: null, mine: null, servers: {} });
}

/**
 * The signed-in person's own plan — what they can create and buy into.
 * `undefined` while the first read is under way; null when the API has no answer.
 */
export function useMyEntitlements(): EntitlementsAnswer | null | undefined {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const held = useEntitlementsStore((s) => (s.userId === userId ? s.mine : null));
  useEffect(() => {
    if (userId) void loadMyEntitlements();
  }, [userId]);
  return held ? held.answer : undefined;
}

/**
 * The plan governing a workspace — its owner's — for what the workspace may
 * use (voice, the widget, public ports, the team). `undefined` while loading.
 */
export function useServerEntitlements(serverId: string | null | undefined): WorkspaceEntitlementsAnswer | null | undefined {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const held = useEntitlementsStore((s) => (serverId && s.userId === userId ? s.servers[serverId] : undefined));
  useEffect(() => {
    if (userId && serverId) void loadServerEntitlements(serverId);
  }, [userId, serverId]);
  if (!serverId) return null;
  return held ? held.answer : undefined;
}
