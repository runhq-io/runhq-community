/**
 * serverActivityApi — the server rail's live badges, from the cloud BE (NOT a
 * workspace): `GET /api/home/server-activity`. Cloud-DB mirrors plus the
 * cached machine state, so polling it never wakes a machine.
 *
 * Mirrors the RunHQ cloud API's server activity service.
 */
import { authedFetch } from '@runhq/ui';
import { API_URL } from '@/lib/env';

export interface ServerActivity {
  serverId: string;
  /** The machine (or BYOD host) is up and serving. */
  online: boolean;
  /** Provider state when known (`running`, `suspended`, …). */
  machineState: string | null;
  /** Deploy runs in flight. */
  deploys: number;
  /** Jobs an agent is working on right now. */
  jobs: number;
}

export async function fetchServerActivity(): Promise<ServerActivity[]> {
  const res = await authedFetch(`${API_URL}/api/home/server-activity`);
  if (!res.ok) throw new Error(`Server activity request failed: ${res.status}`);
  const body = (await res.json()) as { data: ServerActivity[] };
  return body.data;
}
