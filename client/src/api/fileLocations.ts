// The signed-in user's recent Files locations, held by the connected workspace
// server (`/api/me/file-locations`) so they follow the person to any browser or
// device. The server derives WHO from the bearer token and ranks the list.
import { callWorkspaceMe } from './userPreferences';

export interface RecentFileLocation {
  /** Absolute path on the workspace server, forward slashes. */
  path: string;
  isDirectory: boolean;
}

type Answer = { locations: RecentFileLocation[] };

/** This person's suggestions, best first; null when not connected yet. */
export async function getRecentFileLocations(): Promise<RecentFileLocation[] | null> {
  return (await callWorkspaceMe<Answer>('GET', '/api/me/file-locations'))?.locations ?? null;
}

/** Count a visit; answers with the suggestions afterwards. */
export async function recordFileLocationVisit(location: RecentFileLocation): Promise<RecentFileLocation[] | null> {
  return (await callWorkspaceMe<Answer>('POST', '/api/me/file-locations/visits', location))?.locations ?? null;
}

/** Forget one location; answers with the suggestions afterwards. */
export async function forgetFileLocation(path: string): Promise<RecentFileLocation[] | null> {
  return (await callWorkspaceMe<Answer>('DELETE', `/api/me/file-locations?path=${encodeURIComponent(path)}`))?.locations ?? null;
}
