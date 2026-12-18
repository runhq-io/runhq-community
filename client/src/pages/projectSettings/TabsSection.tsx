import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  ProjectTabEntry, PrPreviewStartCommand, PreviewStartCommandSuggestion,
  PreviewServiceEntry, PreviewMode,
} from '@runhq/server-protocol';
import { PrPreviewStartCommandsEditor, makeId } from '../../components/channel-settings/PrPreviewStartCommandsEditor';
import { AiPreviewSetup } from '../../components/channel-settings/AiPreviewSetup';
import { PreviewDiagnosticsCard } from './PreviewDiagnosticsCard';
import type { StartupEntry } from '../../components/channel-settings/usePreviewAutoDetect';
import { PreviewItemsEditor } from './PreviewItemsEditor';
import { SECTIONS, SettingsSection } from '../../components/settings/SettingsSection';
import { FormRow, inputClass } from '../../components/settings/settingsForm';
import { SubTabs } from '../../components/users/crmControls';

/**
 * Per-project "Preview" settings, split into two sub-tabs:
 *
 *   - **Preview** — everything the workspace preview runs: its tabs (web pages
 *     and commands), its services, its mode and the files copied into
 *     previews — one list-and-detail card, {@link PreviewItemsEditor}.
 *   - **PR Preview** — the dedicated commands + one-time setup that run in a PR's
 *     isolated git worktree on the proxied `$PORT`. PR preview supports multiple
 *     start commands (each runs in its own terminal), mirroring normal preview.
 *
 * The Folder (and legacy Activity/Repository) intrinsics are NOT preview tabs: Folder has
 * its own dedicated Files tab, so they are hidden from the Preview editor. They
 * are still persisted in `project.tabs` (the mobile workspace pane uses the
 * Folder entry as its only file access), so they are kept aside and re-attached
 * on every change rather than dropped.
 *
 * PR preview is settings cards: AI setup, the commands, the last boot.
 *
 * The tab list state and persistence stay lifted to {@link ProjectSettingsPage}
 * so the page's shared unsaved-changes bar continues to save name + starting
 * folder + tabs + PR-preview config together in one round-trip — this section is
 * the editor surface for that lifted state, mirroring how the General section
 * binds page-level form state.
 */
interface TabsSectionProps {
  /** Project being configured — enables the Preview magic-wand auto-detect. */
  projectId: string;
  tabs: ProjectTabEntry[];
  onChange: (next: ProjectTabEntry[]) => void;
  /** Dedicated PR-preview start commands (run in a PR's worktree, bind $PORT). */
  prPreviewStartCommands: PrPreviewStartCommand[];
  onPrPreviewStartCommandsChange: (next: PrPreviewStartCommand[]) => void;
  /** Optional one-time setup command (runs once per worktree before start). */
  prPreviewSetupCommand: string;
  onPrPreviewSetupCommandChange: (next: string) => void;
  /**
   * Single-slot preview config. Optional so existing call sites (and tests)
   * that predate the mode keep working — absent reads as plain 'split'.
   */
  previewMode?: PreviewMode;
  onPreviewModeChange?: (next: PreviewMode) => void;
  previewServices?: PreviewServiceEntry[];
  onPreviewServicesChange?: (next: PreviewServiceEntry[]) => void;
  previewBasePort?: number | null;
  onPreviewBasePortChange?: (next: number | null) => void;
  previewCopyPaths?: string[];
  onPreviewCopyPathsChange?: (next: string[]) => void;
}

type SubTab = 'preview' | 'pr-preview';

export const TabsSection: React.FC<TabsSectionProps> = ({
  projectId,
  tabs,
  onChange,
  prPreviewStartCommands,
  onPrPreviewStartCommandsChange,
  prPreviewSetupCommand,
  onPrPreviewSetupCommandChange,
  previewMode = 'split',
  onPreviewModeChange,
  previewServices = [],
  onPreviewServicesChange,
  previewBasePort = null,
  onPreviewBasePortChange,
  previewCopyPaths = [],
  onPreviewCopyPathsChange,
}) => {
  const { t } = useTranslation('projects');
  const [active, setActive] = useState<SubTab>('preview');
  const slotMode = previewMode === 'slot';
  // Never leave the user on a tab that is no longer rendered.
  const activeTab: SubTab = slotMode ? 'preview' : active;

  // Intrinsics (Folder, Activity, Repository) are preserved but hidden — see component doc.
  const isStartup = (e: ProjectTabEntry): e is StartupEntry => e.type === 'browser' || e.type === 'terminal';
  const preserved = tabs.filter((e) => !isStartup(e));
  const editable = tabs.filter(isStartup);

  return (
    <div className={SECTIONS}>
      {/* In slot mode the PR Preview list is not read at all — one $PORT command
          list serves both occupants. Showing a live-looking editor with no
          effect is worse than hiding it; the config is preserved on disk and
          the tab returns the moment the mode is turned off. */}
      {!slotMode && (
        <SubTabs
          label="Preview settings"
          tabs={[
            { id: 'preview' as const, label: t('previewSubTab') },
            { id: 'pr-preview' as const, label: t('prPreviewSubTab') },
          ]}
          value={activeTab}
          onChange={setActive}
          testIdPrefix="preview-subtab-"
          className="-mt-2 border-b border-slate-700/70"
        />
      )}

      {activeTab === 'preview' ? (
        <PreviewItemsEditor
          projectId={projectId}
          tabs={editable}
          onTabsChange={(next) => onChange([...next, ...preserved])}
          services={previewServices}
          onServicesChange={onPreviewServicesChange ?? (() => {})}
          mode={previewMode}
          onModeChange={onPreviewModeChange ?? (() => {})}
          basePort={previewBasePort}
          onBasePortChange={onPreviewBasePortChange ?? (() => {})}
          copyPaths={previewCopyPaths}
          onCopyPathsChange={onPreviewCopyPathsChange ?? (() => {})}
        />
      ) : (
        <>
          <p className="text-sm text-slate-400">{t('prPreviewSectionHelp')}</p>

          <SettingsSection title="Set up with AI">
            <AiPreviewSetup
              projectId={projectId}
              onPrefill={(setupCommand, startCommands: PreviewStartCommandSuggestion[]) => {
                onPrPreviewSetupCommandChange(setupCommand ?? '');
                onPrPreviewStartCommandsChange(
                  startCommands.map((s) => ({ id: makeId(), name: s.name, command: s.command })),
                );
              }}
            />
          </SettingsSection>

          <SettingsSection title="Commands">
            <FormRow label={t('prPreviewSetupCommandLabel')} htmlFor="pr-preview-setup-command" hint={t('prPreviewSetupCommandHelp')}>
              <input
                id="pr-preview-setup-command"
                type="text"
                value={prPreviewSetupCommand}
                onChange={(e) => onPrPreviewSetupCommandChange(e.target.value)}
                placeholder="pnpm i"
                className={inputClass({ mono: true })}
              />
            </FormRow>
            <FormRow label={t('prPreviewStartCommandsLabel')} hint={t('prPreviewStartCommandsHelp')} help={t('prPreviewStartCommandsMore')} stack>
              <PrPreviewStartCommandsEditor
                value={prPreviewStartCommands}
                onChange={onPrPreviewStartCommandsChange}
              />
            </FormRow>
          </SettingsSection>

          <PreviewDiagnosticsCard projectId={projectId} />
        </>
      )}
    </div>
  );
};
