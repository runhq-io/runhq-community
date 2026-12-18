/**
 * Account settings addresses — the pages of a person's own settings (the
 * standalone `/settings` page and the Home hub's ACCOUNT group,
 * `home/settings/<section>`).
 *
 * In the protocol for the same reason as the project-settings sections
 * (projectSettings.ts): the client's rail and routes, and the assistant's
 * `navigate` targets, read ONE list, so a page that is added is a page the
 * assistant can open. The ids are in rail order.
 */
export const ACCOUNT_SETTINGS_SECTIONS = [
  'account',
  'appearance',
  'voice',
  'security',
  'notifications',
  'remote-browser',
  'computers',
  'billing',
  'usage',
  'shortcuts',
  'about',
] as const;

export type AccountSettingsSection = (typeof ACCOUNT_SETTINGS_SECTIONS)[number];
