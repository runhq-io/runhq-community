import { describe, it, expect } from 'vitest';
import {
  PROJECT_SETTINGS_SECTIONS, parseProjectSettingsTarget, projectSettingsSectionTool, projectSettingsTabs, toolSettingsSection,
} from './projectSettings.js';

describe('parseProjectSettingsTarget', () => {
  it('keeps a real section, dropping a tab it does not have', () => {
    expect(parseProjectSettingsTarget('github')).toEqual({ section: 'github' });
    expect(parseProjectSettingsTarget('github', 'email')).toEqual({ section: 'github' });
    expect(parseProjectSettingsTarget('sdk', 'install')).toEqual({ section: 'sdk' });
    expect(parseProjectSettingsTarget('widget')).toEqual({ section: 'widget' });
    expect(parseProjectSettingsTarget('users')).toEqual({ section: 'users' });
  });

  it('keeps a Deploy tab only on Deploy, dropping one it does not have', () => {
    expect(parseProjectSettingsTarget('deploy', 'audits')).toEqual({ section: 'deploy', tab: 'audits' });
    expect(parseProjectSettingsTarget('deploy', 'email')).toEqual({ section: 'deploy' });
    expect(parseProjectSettingsTarget('deploy', 'toString')).toEqual({ section: 'deploy' });
  });

  it('refuses what names no section', () => {
    expect(parseProjectSettingsTarget(null)).toBeNull();
    expect(parseProjectSettingsTarget(42)).toBeNull();
    expect(parseProjectSettingsTarget('nope')).toBeNull();
    expect(parseProjectSettingsTarget('toString')).toBeNull();
    expect(parseProjectSettingsTarget('permissions')).toBeNull();
  });
});

describe('PROJECT_SETTINGS_SECTIONS', () => {
  it('keeps the shared sidebar order, the Danger Zone last', () => {
    const shared = PROJECT_SETTINGS_SECTIONS.filter((s) => ['general', 'tabs', 'github', 'channels', 'jobs', 'deploy', 'danger'].includes(s));
    expect(shared).toEqual(['general', 'tabs', 'github', 'channels', 'jobs', 'deploy', 'danger']);
    expect(PROJECT_SETTINGS_SECTIONS.at(-1)).toBe('danger');
  });

  it('lists the tabs of a tabbed section, and none for the rest', () => {
    expect(projectSettingsTabs('deploy')).toEqual(['environments', 'audits', 'automation', 'tests']);
    expect(projectSettingsTabs('general')).toEqual([]);
  });
});

describe('tool settings sections', () => {
  it('maps Preview and Git to their sections and back', () => {
    expect(toolSettingsSection('preview')).toBe('tabs');
    expect(toolSettingsSection('commits')).toBe('github');
    expect(projectSettingsSectionTool('tabs')).toBe('preview');
    expect(projectSettingsSectionTool('github')).toBe('commits');
  });

  it('has no section for a tool without settings of its own', () => {
    expect(toolSettingsSection('overview')).toBeNull();
    expect(projectSettingsSectionTool('general')).toBeNull();
  });
});
