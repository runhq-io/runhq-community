import { useAppStore, useTabStore, type ProjectSettingsSection } from '@runhq/ui';

/**
 * Deep-link the user to one section of a project's settings. Mirrors the
 * navigation other tabs use to jump into a settings section (e.g. DeployView's
 * "open settings"): set the target section, then switch the project's active
 * tab to Settings. The settings page consumes the section once on mount.
 */
export function openProjectSettingsSection(projectId: string, section: ProjectSettingsSection): void {
  useAppStore.getState().setProjectSettingsSection(section);
  useTabStore.getState().selectTab(projectId, 'settings');
}

/** The project's GitHub settings — where the repo is connected. */
export function openProjectGithubSettings(projectId: string): void {
  openProjectSettingsSection(projectId, 'github');
}
