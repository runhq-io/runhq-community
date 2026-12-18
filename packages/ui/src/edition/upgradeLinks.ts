/**
 * The Community edition's way to RunHQ cloud:
 * every "this needs RunHQ cloud" button links to the sign-up page through
 * here, and nowhere else builds such a URL.
 *
 * The link says which button was pressed and which version of the app it
 * was in — nothing about the install or the person (no install id, no user
 * data).
 */

export const UPGRADE_SIGNUP_URL = 'https://runhq.io/signup';

/** Where in the app an upgrade button sits — the link's `utm_content`. */
export const UPGRADE_ENTRIES = [
  /** Server rail "+". */
  'add_server',
  /** Settings › Servers: connect a remote server or computer. */
  'remote_server',
  /** Settings › Users: a team beyond local accounts. */
  'invite_team',
  /** Settings › Users: single sign-on. */
  'sso',
  /** Settings › Edition, About. */
  'use_hosted',
  /** Notification settings: phone notifications. */
  'mobile_push',
  /** Model provider setup with no key. */
  'inference_pool',
] as const;

export type UpgradeEntry = (typeof UPGRADE_ENTRIES)[number];

/**
 * The sign-up link for one entry point. `appVersion` is the running release
 * (`utm_term`); omitted when unknown rather than sent empty.
 */
export function upgradeUrl(entry: UpgradeEntry, appVersion?: string | null): string {
  const params = new URLSearchParams({
    utm_source: 'oss',
    utm_medium: 'app',
    utm_campaign: 'community',
    utm_content: entry,
  });
  const version = appVersion?.trim();
  if (version) params.set('utm_term', version);
  return `${UPGRADE_SIGNUP_URL}?${params.toString()}`;
}
