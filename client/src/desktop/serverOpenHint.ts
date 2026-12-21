import { useAuthStore, useServerStore } from '@runhq/ui';

const key = 'runhq:opening-online-server';

export function rememberOnlineServer(serverId: string): void {
  const userId = useAuthStore.getState().user?.id;
  const status = useServerStore.getState().cloudServers.get(serverId)?.status;
  try {
    if (userId && (status === 'online' || status === 'running')) {
      localStorage.setItem(key, JSON.stringify({ userId, serverId, at: Date.now() }));
    } else {
      localStorage.removeItem(key);
    }
  } catch {}
}

export function onlineServerOpenAge(serverId: string): number | null {
  try {
    const hint = JSON.parse(localStorage.getItem(key) ?? 'null');
    const age = Date.now() - hint?.at;
    return age >= 0 && age < 15_000 && hint.serverId === serverId
      && !!hint.userId && hint.userId === useAuthStore.getState().user?.id ? age : null;
  } catch {
    return null;
  }
}
