import type { EditionHttpRoutes } from './serverEdition.js';

/**
 * Several sets of an edition's routes, mounted in order; undefined when there
 * are none. Their privacy classes are merged: two sets classifying one door is
 * a composition error (whose class would the guard read?).
 */
export function composeEditionRoutes(...parts: ReadonlyArray<EditionHttpRoutes | null | undefined>): EditionHttpRoutes | undefined {
  const present = parts.filter((p): p is EditionHttpRoutes => !!p);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  return {
    privacy: mergeDisjoint(present.map((p) => p.privacy)),
    attempts: mergeDisjoint(present.map((p) => p.attempts)),
    mountApi: (api, ctx) => { for (const part of present) part.mountApi?.(api, ctx); },
    mountRoot: (root, ctx) => { for (const part of present) part.mountRoot?.(root, ctx); },
    mountLast: (root, ctx) => { for (const part of present) part.mountLast?.(root, ctx); },
  };
}

function mergeDisjoint<T>(maps: ReadonlyArray<Readonly<Record<string, T>> | undefined>): Record<string, T> {
  const merged: Record<string, T> = {};
  for (const map of maps) {
    for (const [key, value] of Object.entries(map ?? {})) {
      if (Object.hasOwn(merged, key)) throw new Error(`Two of the edition's route sets classify ${key}`);
      merged[key] = value;
    }
  }
  return merged;
}
