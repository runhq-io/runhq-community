import { useCallback, useEffect, useRef, useState } from 'react';
import {
  forgetFileLocation,
  getRecentFileLocations,
  recordFileLocationVisit,
  type RecentFileLocation,
} from '../api/fileLocations';

/**
 * The Files path bar's suggestions: the locations this person goes to most,
 * kept per user on the workspace server. `remember` counts a visit, `forget`
 * drops one (at once, before the server answers).
 *
 * Every call answers with the whole list, so only the answer to the latest
 * request is adopted — an earlier one arriving late must not undo a later one.
 */
export function useRecentFileLocations(): {
  locations: RecentFileLocation[];
  remember: (location: RecentFileLocation) => void;
  forget: (path: string) => void;
} {
  const [locations, setLocations] = useState<RecentFileLocation[]>([]);
  const latest = useRef(0);

  const adopt = useCallback((request: Promise<RecentFileLocation[] | null>, what: string) => {
    const seq = ++latest.current;
    request.then(
      (list) => { if (list && seq === latest.current) setLocations(list); },
      (err) => console.warn(`[Files] couldn't ${what} recent locations:`, err),
    );
  }, []);

  useEffect(() => {
    adopt(getRecentFileLocations(), 'load');
  }, [adopt]);

  const remember = useCallback((location: RecentFileLocation) => {
    adopt(recordFileLocationVisit(location), 'save');
  }, [adopt]);

  const forget = useCallback((path: string) => {
    setLocations((prev) => prev.filter((l) => l.path !== path));
    adopt(forgetFileLocation(path), 'update');
  }, [adopt]);

  return { locations, remember, forget };
}
