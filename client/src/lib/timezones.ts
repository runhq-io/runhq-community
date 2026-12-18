/**
 * IANA time zones, as this browser knows them — one place for every zone
 * picker.
 *
 * `Intl.supportedValuesOf('timeZone')` is the runtime's PRIMARY zone names:
 * it leaves out `UTC`, and the viewer's own zone when that is an alias
 * (`Asia/Calcutta` for `Asia/Kolkata`) — the two choices a team most likely
 * wants. So a picker names the zones it needs in front (`timeZoneOptions`),
 * and gets them however the runtime spells its list.
 */

// `supportedValuesOf` is ES2022 and the client's `lib` predates it: typed
// here rather than the whole project's lib level moved for one call.
type IntlWithZones = typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] };

/** The viewer's own zone — what a time means unless they say otherwise. `UTC` when the runtime cannot say. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Every zone the runtime lists; empty on a runtime without `Intl.supportedValuesOf`. */
export function supportedTimeZones(): string[] {
  try {
    return (Intl as IntlWithZones).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    return [];
  }
}

/**
 * The zones to offer: `first` in the order given, then every zone the runtime
 * lists — each once, empty names dropped. A runtime that lists none still
 * offers `first`.
 */
export function timeZoneOptions(...first: string[]): string[] {
  return [...new Set([...first, ...supportedTimeZones()].filter(Boolean))];
}
