/**
 * How a person's initial avatar is drawn — the colour family and the letter —
 * shared by the web (client/src/components/Avatar.tsx, which maps the family
 * to its literal `bg-<family>-500` class) and the app (which reads the same
 * family's 500 step from its theme palette). One hash, so a person is the same
 * colour on the phone as in the browser.
 */

/** The families an avatar can take, in hash order. */
export const AVATAR_FAMILIES = [
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
] as const;

export type AvatarFamily = (typeof AVATAR_FAMILIES)[number];

function hashString(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash = hash & hash;
  }
  return Math.abs(hash);
}

/** The colour family of `name`'s avatar (case-insensitive). */
export function avatarFamily(name: string): AvatarFamily {
  return AVATAR_FAMILIES[hashString(name.toLowerCase()) % AVATAR_FAMILIES.length];
}

/** The one letter an avatar shows: the name's first character, upper-cased. */
export function avatarInitial(name: string): string {
  return name.trim().charAt(0).toUpperCase() || '?';
}
