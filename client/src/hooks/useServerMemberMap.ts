import { useEffect, useState } from 'react';

export interface ServerMember {
  name: string;
  avatarUrl: string | null;
}

/**
 * Resolve a server's members into an `id → { name, avatarUrl }` map, the same
 * source the member sidebar uses. Task/activity surfaces use it to render human
 * names and avatars for `createdBy` / comment authors instead of raw ids.
 *
 * Returns an empty map until the fetch resolves (callers fall back to the
 * denormalized `*Name` fields on the record, so an empty map degrades cleanly).
 * Re-fetches when `serverId` changes; a `null`/`undefined` id yields an empty
 * map and skips the request.
 */
export function useServerMemberMap(serverId: string | null | undefined): Map<string, ServerMember> {
  const [memberMap, setMemberMap] = useState<Map<string, ServerMember>>(new Map());
  useEffect(() => {
    if (!serverId) {
      setMemberMap(new Map());
      return;
    }
    let cancelled = false;
    window.server?.cloud?.getServerMembers(serverId).then((result: any) => {
      if (cancelled) return;
      if (result?.success && result.members) {
        const map = new Map<string, ServerMember>();
        for (const m of result.members) {
          const name = m.user.username || m.user.name;
          if (name) map.set(m.user.id, { name, avatarUrl: m.user.avatarUrl ?? null });
        }
        setMemberMap(map);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [serverId]);
  return memberMap;
}
