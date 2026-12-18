/**
 * What each server may notify this person about: one choice per server, over
 * the two account-level settings (`only_needs_me`, `only_my_jobs`) and the mute.
 *
 * A muted server is a `notification_mutes` row (notificationMutesStore), so the
 * server menu's Mute and this choice are one state. Everything else lives in
 * `user_server_notification_preferences`; no row = same as the account.
 */
import { create } from 'zustand';
import { platform } from '../platform';
import { authedFetch } from '../lib/authedFetch';
import { useNotificationMutesStore } from './notificationMutesStore';

export type ServerNotificationMode = 'account' | 'all' | 'needs_me' | 'my_jobs' | 'my_jobs_needs_me' | 'muted';

export const SERVER_NOTIFICATION_MODES: ReadonlyArray<{ id: ServerNotificationMode; label: string }> = [
  { id: 'account', label: 'Same as account' },
  { id: 'all', label: 'Everything' },
  { id: 'needs_me', label: 'When a job needs me' },
  { id: 'my_jobs', label: 'My jobs' },
  { id: 'my_jobs_needs_me', label: 'When my jobs need me' },
  { id: 'muted', label: 'Muted' },
];

interface Override { only_needs_me: boolean | null; only_my_jobs: boolean | null }

const CHOICES: Record<Exclude<ServerNotificationMode, 'muted'>, Override> = {
  account: { only_needs_me: null, only_my_jobs: null },
  all: { only_needs_me: false, only_my_jobs: false },
  needs_me: { only_needs_me: true, only_my_jobs: false },
  my_jobs: { only_needs_me: false, only_my_jobs: true },
  my_jobs_needs_me: { only_needs_me: true, only_my_jobs: true },
};

function modeOf(o: Override | undefined): Exclude<ServerNotificationMode, 'muted'> {
  if (!o || (o.only_needs_me === null && o.only_my_jobs === null)) return 'account';
  if (o.only_needs_me) return o.only_my_jobs ? 'my_jobs_needs_me' : 'needs_me';
  return o.only_my_jobs ? 'my_jobs' : 'all';
}

interface State {
  /** Server id → chosen mode, muted aside. Absent = same as the account. */
  modes: Record<string, Exclude<ServerNotificationMode, 'muted'>>;
  loaded: boolean;
  fetchInitial: () => Promise<void>;
  /** Throws when it could not be saved; the choice is rolled back. */
  setMode: (serverId: string, mode: ServerNotificationMode) => Promise<void>;
}

export const useServerNotificationModesStore = create<State>((set, get) => ({
  modes: {},
  loaded: false,

  fetchInitial: async () => {
    const res = await authedFetch(`${platform().env.apiUrl}/api/notifications/server-preferences`);
    if (!res.ok) throw new Error(`Failed (${res.status})`);
    const data = await res.json() as { servers?: Array<Override & { server_id: string }> };
    const modes: State['modes'] = {};
    for (const row of data.servers ?? []) modes[row.server_id] = modeOf(row);
    set({ modes, loaded: true });
  },

  setMode: async (serverId, mode) => {
    const mutes = useNotificationMutesStore.getState();
    if (mode === 'muted') {
      await mutes.mute('server', serverId, null);
      return;
    }
    const before = get().modes;
    set({ modes: { ...before, [serverId]: mode } });
    try {
      const res = await authedFetch(
        `${platform().env.apiUrl}/api/notifications/server-preferences/${encodeURIComponent(serverId)}`,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(CHOICES[mode]) },
      );
      if (!res.ok) throw new Error(`Save failed (${res.status})`);
    } catch (err) {
      set({ modes: before });
      throw err;
    }
    if (mutes.isMuted('server', serverId)) await mutes.unmute('server', serverId);
  },
}));
