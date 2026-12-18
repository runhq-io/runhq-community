import { describe, it, expect } from 'vitest';
import { useAppStore } from './appStore';

describe('setProjectSettingsSection', () => {
  it('stores the channels section', () => {
    useAppStore.getState().setProjectSettingsSection('channels');
    expect(useAppStore.getState().projectSettingsSection).toBe('channels');
    expect(useAppStore.getState().projectSettingsTab).toBeNull();
  });

  it('carries a Deploy tab with the deploy section, and only with it', () => {
    useAppStore.getState().setProjectSettingsSection('deploy', 'audits');
    expect(useAppStore.getState()).toMatchObject({ projectSettingsSection: 'deploy', projectSettingsTab: 'audits' });
    useAppStore.getState().setProjectSettingsSection('deploy', 'payments');
    expect(useAppStore.getState().projectSettingsTab).toBeNull();
    useAppStore.getState().setProjectSettingsSection('github', 'audits');
    expect(useAppStore.getState().projectSettingsTab).toBeNull();
    useAppStore.getState().setProjectSettingsSection(null);
    expect(useAppStore.getState()).toMatchObject({ projectSettingsSection: null, projectSettingsTab: null });
  });
});
