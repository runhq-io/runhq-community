import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ChevronLeft, ChevronRight, Folder, FolderOpen, Loader, Lock, X } from 'lucide-react';
import {
  TOOLS,
  DEPLOY_SETTINGS_TABS,
  PROJECT_SETTINGS_TOOL_SECTIONS,
  isSettingsTabOf,
  isDeploySettingsTab,
  isOfferedTool,
  parseProjectSettingsTarget,
  useAppStore,
  useHasPermission,
  useProjectStore,
  type SettingsTabOf,
  type DeploySettingsTab,
  type ProjectSettingsSection,
  type ProjectSettingsTarget,
} from '@runhq/ui';
import { SandboxSection } from './projectSettings/SandboxSection';
import { WorktreeRulesSection } from './projectSettings/WorktreeRulesSection';
import { CoderGatewaySection } from './projectSettings/CoderGatewaySection';
import { SecretsSection } from './projectSettings/SecretsSection';
import { GitHubSection } from './projectSettings/GitHubSection';
import { TabsSection } from './projectSettings/TabsSection';
import { CrmSettings } from '../components/crm-settings/CrmSettings';
import SdkInstall from '../components/widget/SdkInstall';
import WidgetIntegration from '../components/widget/WidgetIntegration';
import { WidgetUsers } from '../components/widget/WidgetUsers';
import { CRM_SETTINGS_GROUPS, CRM_SETTINGS_TAB_META } from '../components/crm-settings/crmSettingsTabs';
import { PAGE, PAGE_WIDE, PageHeader, SECTIONS, SettingsSection } from '../components/settings/SettingsSection';
import { FormRow, inputClass } from '../components/settings/settingsForm';
import { EditorButton, SECONDARY_BUTTON } from '../components/users/crmControls';
import { DeleteProjectModal } from '../components/DeleteProjectModal';
import { IS_COMMUNITY, type EditionCapability } from '@runhq/ui/edition/edition';
import { useServerStatusStore } from '@runhq/ui';
import { ProjectBrandingSection } from '../components/ProjectBrandingSection';
import { JobsSection, readAutoCloseForm, formToAutoCloseConfig, type AutoCloseFormState } from './projectSettings/JobsSection';
import { DeploySection } from './projectSettings/DeploySection';
import { DEPLOY_TAB_LABEL } from './projectSettings/deploySettingsTabs';
import { buildSettingsSearchIndex, revealSettingsField, searchSettings, type SettingsSearchItem } from './projectSettings/settingsSearch';
import { SettingsSearchInput, SettingsSearchResults, useSettingsSearch } from './projectSettings/SettingsSearchBox';
import { AutomationSection } from './projectSettings/AutomationSection';
import { DeployAutomationSection } from './projectSettings/DeployAutomationSection';
import { TaskChannelsSection } from '../components/settings/TaskChannelsSection';
import { useSandboxState } from './projectSettings/useSandboxState';
import { resolveProjectTabs, resolveProjectPrPreviewStartCommands } from '../lib/projectTabs';
import type { Project, ProjectTabEntry, PrPreviewStartCommand, DeployAudit, DeployEnvironment, PreviewMode, PreviewServiceEntry } from '@runhq/server-protocol';

/**
 * Project settings — drawn like the CRM settings: a rail of sections on the
 * left, grouped as the user thinks of them (the project's own setup; then,
 * under Tools, the settings of individual tools — each named as the tool
 * itself is, so renaming a tool renames its settings; then the Danger zone),
 * and the chosen section beside it under its title and one line saying what
 * it is for, as a stack of cards.
 *
 * The CRM's settings have pages of their own. While the CRM is open they are
 * listed under it in this rail, and the CRM settings draw no rail of their
 * own — one rail, one list of places. (On a phone this rail is a strip of
 * sections and the CRM keeps its own strip of pages.)
 *
 * General, Preview, Jobs and Deploy edit the project record and share one
 * Save bar; every other section saves as it changes.
 *
 * A search over the rail finds any section, tab, card or field by its name
 * (settingsSearch.ts), opens it, and points at it on the page.
 */

/**
 * Setup sections that are RunHQ cloud's — the SDK and the widget report to it
 * and are served by it. The Community build has neither (their pages are
 * stubbed out of it: client/build-config/edition.ts), so neither has a row.
 */
const CLOUD_ONLY_SETUP_SECTIONS: ReadonlySet<ProjectSettingsSection> = new Set(['sdk', 'widget', 'forum', 'users', 'roles']);

/** The project's own setup, in rail order. */
const ALL_SETUP_SECTIONS: { id: ProjectSettingsSection; labelKey: string; purposeKey: string; capability?: EditionCapability }[] = [
  { id: 'general', labelKey: 'sectionGeneral', purposeKey: 'purposeGeneral' },
  { id: 'secrets', labelKey: 'sectionSecrets', purposeKey: 'purposeSecrets' },
  // The project's, not one tool's: Analytics, Marketing, Evolve, Errors and
  // Sales & Support all read what the SDK records.
  { id: 'sdk', labelKey: 'sectionSdk', purposeKey: 'purposeSdk' },
  // What the SDK puts on the site, its forum (voting and the stars people
  // earn), the app's users who sign in to it, and what each may do there —
  // the project's too, not one tool's.
  { id: 'widget', labelKey: 'sectionWidget', purposeKey: 'purposeWidget' },
  { id: 'forum', labelKey: 'sectionForum', purposeKey: 'purposeForum' },
  { id: 'users', labelKey: 'sectionUsers', purposeKey: 'purposeUsers' },
  { id: 'roles', labelKey: 'sectionRoles', purposeKey: 'purposeRoles' },
  { id: 'sandbox', labelKey: 'sectionSandbox', purposeKey: 'purposeSandbox' },
  { id: 'worktreeRules', labelKey: 'sectionWorktreeRules', purposeKey: 'purposeWorktreeRules' },
  // Where the project's coder CLIs send their model calls; on servers that take the owner's own models.
  { id: 'coderGateway', labelKey: 'sectionCoderGateway', purposeKey: 'purposeCoderGateway', capability: 'byoModel' },
];

const SETUP_SECTIONS = IS_COMMUNITY
  ? ALL_SETUP_SECTIONS.filter((s) => !CLOUD_ONLY_SETUP_SECTIONS.has(s.id))
  : ALL_SETUP_SECTIONS;

/** Sections that lay out their own page (scroll body, Save bar) under the rail. */
/** A tab of the CRM settings section (none in an edition without one). */
type CrmTab = SettingsTabOf<'crm'>;

const OWN_LAYOUT_SECTIONS: ReadonlySet<ProjectSettingsSection> = new Set(['crm', 'widget', 'forum', 'roles']);

/** Sections built around a list-and-detail card, which get the wider page. */
const WIDE_SECTIONS: ReadonlySet<ProjectSettingsSection> = new Set(['tabs', 'deploy']);

/** What each tool's settings are for — the one line under the section's title. */
const TOOL_PURPOSE_KEYS: Partial<Record<ProjectSettingsSection, string>> = {
  tabs: 'purposeTabs',
  github: 'purposeGitHub',
  crm: 'purposeCrm',
  channels: 'purposeChannels',
  jobs: 'purposeJobs',
  deploy: 'purposeDeploy',
};

interface RailItem {
  id: ProjectSettingsSection;
  label: string;
  purpose: string;
}

interface RailGroup {
  /** Absent for the closing group (the Danger zone), set off by a rule alone. */
  heading?: string;
  items: RailItem[];
}

interface DirEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

const FolderPicker: React.FC<{
  currentPath: string;
  onSelect: (path: string) => void;
  onClose: () => void;
  t: (key: string) => string;
}> = ({ currentPath, onSelect, onClose, t }) => {
  const [browsePath, setBrowsePath] = useState(currentPath || '/');
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDir = useCallback(async (dirPath: string) => {
    setLoading(true);
    setError(null);
    try {
      const result = await window.server?.files?.listDir(dirPath);
      if (result?.success && result.files) {
        const dirs = result.files
          .filter((f: DirEntry) => f.isDirectory)
          .sort((a: DirEntry, b: DirEntry) => a.name.localeCompare(b.name));
        setEntries(dirs);
        setBrowsePath(dirPath);
      } else {
        setError(result?.error || 'Failed to list directory');
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDir(browsePath);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const parentPath = browsePath === '/' ? null : browsePath.replace(/\/[^/]+\/?$/, '') || '/';

  return (
    <div className="mt-2 w-full overflow-hidden rounded-lg border border-slate-600 bg-slate-900">
      <div className="flex items-center gap-2 border-b border-slate-700/70 px-3 py-2">
        <Folder className="h-4 w-4 shrink-0 text-slate-400" />
        <span className="flex-1 truncate font-mono text-xs text-slate-300">{browsePath}</span>
        <EditorButton primary onClick={() => { onSelect(browsePath); onClose(); }}>
          {t('select')}
        </EditorButton>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('cancel')}
          className="rounded-md p-1 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="max-h-56 overflow-y-auto">
        {loading ? (
          <div className="flex items-center justify-center py-4">
            <Loader className="h-4 w-4 animate-spin text-slate-400" />
          </div>
        ) : error ? (
          <div className="px-3 py-3 text-xs text-rose-300">{error}</div>
        ) : (
          <div className="py-1">
            {parentPath !== null && (
              <button
                type="button"
                onClick={() => loadDir(parentPath)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-slate-700/40"
              >
                <ChevronLeft className="h-3.5 w-3.5 text-slate-400" />
                <span className="text-xs text-slate-400">..</span>
              </button>
            )}
            {entries.length === 0 && !loading && (
              <div className="px-3 py-2 text-xs text-slate-400">{t('noSubdirectories')}</div>
            )}
            {entries.map((entry) => (
              <button
                type="button"
                key={entry.path}
                onClick={() => loadDir(entry.path)}
                className="group flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-slate-700/40"
              >
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                <span className="flex-1 truncate text-xs text-slate-200">{entry.name}</span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500 group-hover:text-slate-300" />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

/** The Deploy section opens on its environments. */
const DEFAULT_DEPLOY_TAB: DeploySettingsTab = 'environments';

interface ProjectSettingsPageProps {
  project: Project;
  onBack?: () => void;
  /**
   * Persist the active section as `?section=` on the settings-tab URL so a
   * refresh restores it. Only the URL-addressed host (TabContent's Settings
   * tab, at /server/:sid/project/:pid/settings) opts in — the store-driven
   * overlay host (mobile drawer / project header) renders on top of an
   * arbitrary page and must not write its section onto that page's URL.
   */
  syncSectionToUrl?: boolean;
}

export const ProjectSettingsPage: React.FC<ProjectSettingsPageProps> = ({ project, onBack, syncSectionToUrl }) => {
  const { t } = useTranslation('projects');
  const updateProject = useProjectStore((s) => s.updateProject);
  const deleteProject = useProjectStore((s) => s.deleteProject);
  const canManageTodos = useHasPermission('manage_todos');

  // Deep-link section (e.g. the workspace `+` button opens us straight on
  // "Tabs"). Seed the initial section from it, then consume it once so a later
  // manual navigation back here isn't yanked away (mirrors ServerSettings).
  const projectSettingsSection = useAppStore((s) => s.projectSettingsSection);
  const projectSettingsTab = useAppStore((s) => s.projectSettingsTab);
  const setProjectSettingsSection = useAppStore((s) => s.setProjectSettingsSection);

  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  // URL-addressed = the opted-in host AND the pathname is actually this
  // project's settings tab. The keep-alive tab shell leaves this pane mounted
  // (hidden) while other tabs own the pathname; `?section=` must only be read
  // or written while the settings path itself is live.
  const urlAddressed =
    !!syncSectionToUrl && location.pathname.endsWith(`/project/${project.id}/settings`);

  // Where the page opens: an explicit deep-link (store) wins over the URL a
  // refresh left behind (`?section=&tab=`, retired ids included — the parse
  // maps them); absent both, General.
  const [initial] = useState(() =>
    (projectSettingsSection ? { section: projectSettingsSection, tab: projectSettingsTab ?? undefined } : null)
    ?? (urlAddressed ? parseProjectSettingsTarget(searchParams.get('section'), searchParams.get('tab')) : null)
    ?? { section: 'general' as const },
  );
  const [activeSection, setActiveSection] = useState<ProjectSettingsSection>(initial.section);
  // The CRM section's tab; undefined lets CrmSettings pick its own default.
  const [crmTab, setCrmTab] = useState<CrmTab | undefined>(isSettingsTabOf('crm', initial.tab) ? initial.tab : undefined);
  // The Deploy section's tab.
  const [deployTab, setDeployTab] = useState<DeploySettingsTab>(isDeploySettingsTab(initial.tab) ? initial.tab : DEFAULT_DEPLOY_TAB);
  // The CRM page on show — the tab above, or the default CrmSettings opened
  // on — so the rail marks it. Never written to the URL.
  const [crmTabShown, setCrmTabShown] = useState<CrmTab | null>(null);

  useEffect(() => {
    if (!projectSettingsSection) return;
    setActiveSection(projectSettingsSection);
    if (projectSettingsSection === 'crm') setCrmTab(isSettingsTabOf('crm', projectSettingsTab) ? projectSettingsTab : undefined);
    if (projectSettingsSection === 'deploy') setDeployTab(isDeploySettingsTab(projectSettingsTab) ? projectSettingsTab : DEFAULT_DEPLOY_TAB);
    // Consume-once: a later manual navigation back here isn't yanked away.
    setProjectSettingsSection(null);
  }, [projectSettingsSection, projectSettingsTab, setProjectSettingsSection]);

  // Mirror the open place into `?section=` (+ `&tab=` in the CRM and Deploy) so
  // a refresh restores it. Defaults (General, Deploy's Environments) keep the
  // bare URL. Also re-fires when this pane becomes URL-addressed again after a
  // tab round-trip (the restored settings pathname arrives without the params).
  useEffect(() => {
    if (!urlAddressed) return;
    const section = activeSection === 'general' ? null : activeSection;
    const tab = activeSection === 'crm' ? crmTab ?? null
      : activeSection === 'deploy' && deployTab !== DEFAULT_DEPLOY_TAB ? deployTab
      : null;
    if (searchParams.get('section') === section && searchParams.get('tab') === tab) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (section) next.set('section', section);
        else next.delete('section');
        if (tab) next.set('tab', tab);
        else next.delete('tab');
        return next;
      },
      { replace: true },
    );
  }, [urlAddressed, activeSection, crmTab, deployTab, searchParams, setSearchParams]);
  const [name, setName] = useState(project.name);
  const [startingFolder, setStartingFolder] = useState(project.startingFolder || '');
  const [tabs, setTabs] = useState<ProjectTabEntry[]>(() => resolveProjectTabs(project));
  const [prPreviewStartCommands, setPrPreviewStartCommands] = useState<PrPreviewStartCommand[]>(() => resolveProjectPrPreviewStartCommands(project));
  const [prPreviewSetupCommand, setPrPreviewSetupCommand] = useState(project.prPreviewSetupCommand || '');
  const [previewMode, setPreviewMode] = useState<PreviewMode>(project.previewMode === 'slot' ? 'slot' : 'split');
  const [previewServices, setPreviewServices] = useState<PreviewServiceEntry[]>(() => project.previewServices ?? []);
  const [previewBasePort, setPreviewBasePort] = useState<number | null>(project.previewBasePort ?? null);
  const [previewCopyPaths, setPreviewCopyPaths] = useState<string[]>(() => project.previewCopyPaths ?? []);
  const [autoCloseForm, setAutoCloseForm] = useState<AutoCloseFormState>(() => readAutoCloseForm(project.autoCloseDeployedJobs));
  const [deployEnvs, setDeployEnvs] = useState<DeployEnvironment[]>(() => project.deployConfig?.environments ?? []);
  // The deploy config's audits: the same draft as its environments, saved with them.
  const [deployAudits, setDeployAudits] = useState<DeployAudit[]>(() => project.deployConfig?.audits ?? []);
  const [showFolderPicker, setShowFolderPicker] = useState(false);

  // Drive the "sandbox is off" nudge on the General page. The sandbox is
  // opt-in — new projects ship with it off — so this is how a project that
  // has neither enabled it nor opted into trusted mode learns it exists.
  const { state: sandboxState } = useSandboxState(project.id);
  const showSandboxBanner =
    !!sandboxState && !sandboxState.enabled && !sandboxState.trusted;

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(false);

  // The project record's editable fields, back to what is stored.
  const resetForm = useCallback(() => {
    setName(project.name);
    setStartingFolder(project.startingFolder || '');
    setTabs(resolveProjectTabs(project));
    setPrPreviewStartCommands(resolveProjectPrPreviewStartCommands(project));
    setPrPreviewSetupCommand(project.prPreviewSetupCommand || '');
    setPreviewMode(project.previewMode === 'slot' ? 'slot' : 'split');
    setPreviewServices(project.previewServices ?? []);
    setPreviewBasePort(project.previewBasePort ?? null);
    setPreviewCopyPaths(project.previewCopyPaths ?? []);
    setAutoCloseForm(readAutoCloseForm(project.autoCloseDeployedJobs));
    setDeployEnvs(project.deployConfig?.environments ?? []);
    setDeployAudits(project.deployConfig?.audits ?? []);
  }, [project]);

  useEffect(() => {
    resetForm();
  }, [project.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // The stored project can change under the open form — the agent adds a
  // deploy environment, a teammate saves from another tab. A field the
  // person has not touched (still equal to the stored value it was loaded
  // from) follows the new stored value; one they edited keeps their edit.
  // Without this the form showed the old value, counted the stored change
  // as an unsaved edit, and Save wrote the old value back over it.
  const loadedFrom = useRef(project);
  useEffect(() => {
    const prev = loadedFrom.current;
    loadedFrom.current = project;
    if (prev === project || prev.id !== project.id) return;
    const follow = <T,>(current: T, read: (p: Project) => T, set: (value: T) => void) => {
      const was = read(prev);
      const now = read(project);
      if (JSON.stringify(current) === JSON.stringify(was) && JSON.stringify(now) !== JSON.stringify(was)) set(now);
    };
    follow(name, (p) => p.name, setName);
    follow(startingFolder, (p) => p.startingFolder || '', setStartingFolder);
    follow(tabs, resolveProjectTabs, setTabs);
    follow(prPreviewStartCommands, resolveProjectPrPreviewStartCommands, setPrPreviewStartCommands);
    follow(prPreviewSetupCommand, (p) => p.prPreviewSetupCommand || '', setPrPreviewSetupCommand);
    follow(previewMode, (p): PreviewMode => (p.previewMode === 'slot' ? 'slot' : 'split'), setPreviewMode);
    follow(previewServices, (p) => p.previewServices ?? [], setPreviewServices);
    follow(previewBasePort, (p) => p.previewBasePort ?? null, setPreviewBasePort);
    follow(previewCopyPaths, (p) => p.previewCopyPaths ?? [], setPreviewCopyPaths);
    follow(autoCloseForm, (p) => readAutoCloseForm(p.autoCloseDeployedJobs), setAutoCloseForm);
    follow(deployEnvs, (p) => p.deployConfig?.environments ?? [], setDeployEnvs);
    follow(deployAudits, (p) => p.deployConfig?.audits ?? [], setDeployAudits);
  }, [project]); // eslint-disable-line react-hooks/exhaustive-deps -- runs on a stored change, reading the form as it is then

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && onBack) onBack();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onBack]);

  const hasChanges =
    name !== project.name ||
    startingFolder !== (project.startingFolder || '') ||
    JSON.stringify(tabs) !== JSON.stringify(resolveProjectTabs(project)) ||
    JSON.stringify(prPreviewStartCommands) !== JSON.stringify(resolveProjectPrPreviewStartCommands(project)) ||
    prPreviewSetupCommand !== (project.prPreviewSetupCommand || '') ||
    previewMode !== (project.previewMode === 'slot' ? 'slot' : 'split') ||
    JSON.stringify(previewServices) !== JSON.stringify(project.previewServices ?? []) ||
    (previewBasePort ?? null) !== (project.previewBasePort ?? null) ||
    JSON.stringify(previewCopyPaths) !== JSON.stringify(project.previewCopyPaths ?? []) ||
    JSON.stringify(formToAutoCloseConfig(autoCloseForm)) !== JSON.stringify(formToAutoCloseConfig(readAutoCloseForm(project.autoCloseDeployedJobs))) ||
    JSON.stringify(deployEnvs) !== JSON.stringify(project.deployConfig?.environments ?? []) ||
    JSON.stringify(deployAudits) !== JSON.stringify(project.deployConfig?.audits ?? []);

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      await updateProject(project.id, {
        name: name.trim(),
        startingFolder: startingFolder.trim() || null,
        tabs,
        prPreviewStartCommands,
        prPreviewSetupCommand: prPreviewSetupCommand.trim() || null,
        previewMode,
        previewServices,
        previewCopyPaths,
        // Slot mode needs a pinned port; default to the conventional 3000 rather
        // than persisting null, which would silently fall back to dynamic ports
        // and break the stable preview URL the mode exists to provide.
        previewBasePort: previewMode === 'slot' ? (previewBasePort ?? 3000) : previewBasePort,
        autoCloseDeployedJobs: formToAutoCloseConfig(autoCloseForm),
        // The whole deploy config: the workspace replaces it on save.
        deployConfig: { environments: deployEnvs, audits: deployAudits },
      });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (error) {
      console.error('Failed to save project settings:', error);
      setSaveError(error instanceof Error ? error.message : t('failedToSave'));
    } finally {
      setSaving(false);
    }
  };

  // Deleting a project needs the type-the-name confirmation (DeleteProjectModal),
  // and the server requires the confirmed name too. Errors are rethrown so the
  // modal can show them; navigating "back" on a failed delete would imply it worked.
  const handleConfirmDelete = async (confirmedName: string) => {
    setDeleting(true);
    try {
      await deleteProject(project.id, confirmedName);
      setPendingDelete(false);
      if (onBack) onBack();
    } finally {
      setDeleting(false);
    }
  };

  // Bumped when the CRM page on show is pressed again in the rail.
  const [crmReset, setCrmReset] = useState(0);
  const openCrmTab = (tab: CrmTab) => {
    if (activeSection === 'crm' && tab === (crmTab ?? crmTabShown)) setCrmReset((n) => n + 1);
    setActiveSection('crm');
    setCrmTab(tab);
  };

  /** A place one section links to in another (the SDK → the CRM's Widget, and back). */
  const openPlace = (place: ProjectSettingsTarget) => {
    if (place.section === 'crm' && place.tab) openCrmTab(place.tab);
    else {
      if (place.section === 'deploy' && place.tab) setDeployTab(place.tab);
      setActiveSection(place.section);
    }
  };

  const serverEdition = useServerStatusStore((s) => s.edition);
  const groups = useMemo<RailGroup[]>(() => [
    {
      heading: t('sectionGroupProject'),
      items: SETUP_SECTIONS
        .filter(({ id, capability }) => !capability || serverEdition?.capabilities.has(capability) || id === activeSection)
        .map(({ id, labelKey, purposeKey }) => ({ id, label: t(labelKey), purpose: t(purposeKey) })),
    },
    {
      heading: t('sectionGroupTools'),
      // A parked tool's settings leave the rail (and so the search) with the
      // tool. Like the tool, a link still opens them — and while they are
      // open their row stays, since the CRM's own pages hang off it.
      items: PROJECT_SETTINGS_TOOL_SECTIONS.filter(({ section, tool }) => isOfferedTool(tool) || section === activeSection).map(({ section, tool }) => ({ id: section, label: TOOLS[tool].label, purpose: TOOL_PURPOSE_KEYS[section] ? t(TOOL_PURPOSE_KEYS[section]) : '' })),
    },
    { items: [{ id: 'danger', label: t('sectionDangerZone'), purpose: t('dangerZoneDesc') }] },
  ], [t, activeSection, serverEdition]);

  const activeItem = groups.flatMap((g) => g.items).find((item) => item.id === activeSection);

  // Search across every section, tab, card and field.
  const searchIndex = useMemo(() => buildSettingsSearchIndex({
    sections: new Map(groups.flatMap((g) => g.items).map((item) => [item.id, { label: item.label, purpose: item.purpose }])),
    crmTabs: new Map(CRM_SETTINGS_TAB_META.map((tab) => [tab.id, { label: tab.label, purpose: tab.purpose }])),
    deployTabs: new Map(DEPLOY_SETTINGS_TABS.map((tab) => [tab, { label: DEPLOY_TAB_LABEL[tab] }])),
  }, t), [groups, t]);
  const runSearch = useCallback((query: string) => searchSettings(searchIndex, query), [searchIndex]);
  const search = useSettingsSearch(runSearch);
  const contentRef = useRef<HTMLDivElement>(null);
  // The hit to point at once its page has drawn; a fresh object per pick, so
  // picking the same hit again points again.
  const [reveal, setReveal] = useState<{ anchor: NonNullable<SettingsSearchItem['anchor']> } | null>(null);
  const openSearchResult = (item: SettingsSearchItem) => {
    openPlace(item.place);
    search.setOpenedId(item.id);
    setReveal(item.anchor ? { anchor: item.anchor } : null);
  };
  useEffect(() => {
    if (!reveal || !contentRef.current) return;
    return revealSettingsField(contentRef.current, reveal.anchor);
  }, [reveal]);

  const renderSection = () => {
    switch (activeSection) {
      case 'general':
        return (
          <div className={SECTIONS}>
            {showSandboxBanner && (
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-700/70 bg-slate-800/50 px-5 py-3.5">
                <Lock className="h-4 w-4 shrink-0 text-amber-300" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-slate-100">{t('sandboxBannerTitle')}</div>
                  <div className="mt-0.5 text-xs text-slate-400">{t('sandboxBannerDesc')}</div>
                </div>
                <button type="button" onClick={() => setActiveSection('sandbox')} className={SECONDARY_BUTTON}>
                  {t('sandboxBannerCta')}
                </button>
              </div>
            )}
            <SettingsSection title={t('generalSettings')}>
              <FormRow label={t('projectName')} htmlFor="project-settings-name">
                <input
                  id="project-settings-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={32}
                  className={`${inputClass()} sm:max-w-sm`}
                  placeholder={t('namePlaceholder')}
                />
              </FormRow>
              <FormRow label={t('agentStartFolder')} htmlFor="project-settings-folder" hint={t('startFolderHelp')}>
                <input
                  id="project-settings-folder"
                  type="text"
                  value={startingFolder}
                  onChange={(e) => setStartingFolder(e.target.value)}
                  placeholder={t('startFolderPlaceholder')}
                  className={`${inputClass({ mono: true })} min-w-0 flex-1 basis-0`}
                />
                <button
                  type="button"
                  onClick={() => setShowFolderPicker(!showFolderPicker)}
                  aria-label={t('browseFolders')}
                  aria-expanded={showFolderPicker}
                  title={t('browseFolders')}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                    showFolderPicker
                      ? 'border-blue-300 bg-blue-900/50 text-blue-200'
                      : 'border-slate-600 text-slate-400 hover:border-slate-500 hover:text-slate-100'
                  }`}
                >
                  <FolderOpen className="h-4 w-4" />
                </button>
                {showFolderPicker && (
                  <FolderPicker
                    currentPath={startingFolder || '/'}
                    onSelect={setStartingFolder}
                    onClose={() => setShowFolderPicker(false)}
                    t={t}
                  />
                )}
              </FormRow>
            </SettingsSection>
            <ProjectBrandingSection serverId={project.serverId} projectId={project.id} />
          </div>
        );

      case 'tabs':
        return (
          <TabsSection
            projectId={project.id}
            tabs={tabs}
            onChange={setTabs}
            prPreviewStartCommands={prPreviewStartCommands}
            onPrPreviewStartCommandsChange={setPrPreviewStartCommands}
            prPreviewSetupCommand={prPreviewSetupCommand}
            onPrPreviewSetupCommandChange={setPrPreviewSetupCommand}
            previewMode={previewMode}
            onPreviewModeChange={setPreviewMode}
            previewServices={previewServices}
            onPreviewServicesChange={setPreviewServices}
            previewBasePort={previewBasePort}
            onPreviewBasePortChange={setPreviewBasePort}
            previewCopyPaths={previewCopyPaths}
            onPreviewCopyPathsChange={setPreviewCopyPaths}
          />
        );

      case 'crm':
        return (
          <CrmSettings
            serverId={project.serverId}
            projectId={project.id}
            tab={crmTab}
            onTabChange={setCrmTab}
            onActiveTabChange={setCrmTabShown}
            resetKey={crmReset}
            embedded
          />
        );

      case 'sdk':
        return <SdkInstall target={{ kind: 'project', project, serverId: project.serverId }} onOpen={openPlace} />;

      case 'widget':
      case 'forum':
      case 'roles':
        // One form for all three (same element, same key): an edit on one
        // survives a switch to another, and its Save bar persists them together.
        return (
          <WidgetIntegration
            key="widget-form"
            target={{ kind: 'project', project, serverId: project.serverId }}
            pane={activeSection}
            onOpen={openPlace}
            header={activeItem && <PageHeader title={activeItem.label} purpose={activeItem.purpose} />}
          />
        );

      case 'users':
        return <WidgetUsers serverId={project.serverId} projectId={project.id} onOpen={openPlace} />;

      case 'sandbox':
        return <SandboxSection projectId={project.id} />;

      case 'worktreeRules':
        return <WorktreeRulesSection projectId={project.id} />;

      case 'coderGateway':
        return <CoderGatewaySection projectId={project.id} />;

      case 'secrets':
        return <SecretsSection projectId={project.id} />;

      case 'github':
        return <GitHubSection projectId={project.id} projectName={project.name} onOpenJobs={() => setActiveSection('jobs')} />;

      case 'channels':
        return (
          <TaskChannelsSection
            projectId={project.id}
            isAdmin={canManageTodos}
            onConfigure={() => setActiveSection('widget')}
          />
        );

      case 'jobs':
        return (
          <JobsSection
            value={autoCloseForm}
            onChange={setAutoCloseForm}
            environments={deployEnvs}
            onOpenDeploy={() => setActiveSection('deploy')}
            automation={
              <AutomationSection
                project={project}
                onOpenGit={() => setActiveSection('github')}
              />
            }
          />
        );

      case 'deploy':
        return (
          <DeploySection
            tab={deployTab}
            onTabChange={setDeployTab}
            projectId={project.id}
            serverId={project.serverId}
            environments={deployEnvs}
            onChange={setDeployEnvs}
            audits={deployAudits}
            onAuditsChange={setDeployAudits}
            baseBranch={project.baseBranch}
            storedEnvironments={project.deployConfig?.environments}
            automation={(openEnvironment) => (
              <DeployAutomationSection
                project={project}
                onOpenGit={() => setActiveSection('github')}
                onOpenJobs={() => setActiveSection('jobs')}
                onOpenEnvironment={openEnvironment}
              />
            )}
          />
        );

      case 'danger':
        return (
          <div className={SECTIONS}>
            <SettingsSection
              title={t('deleteProject')}
              action={
                <button
                  type="button"
                  onClick={() => setPendingDelete(true)}
                  disabled={deleting}
                  className="inline-flex h-8 items-center rounded-lg bg-rose-300 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-rose-200 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {deleting ? t('deleting') : t('deleteProjectButton')}
                </button>
              }
            >
              <p className="text-sm text-slate-300">{t('deleteProjectWarning')}</p>
            </SettingsSection>
          </div>
        );
    }
  };


  return (
    // `text-roomy`: a content page — the CRM settings' type, whichever section is open.
    <div className="text-roomy flex h-full min-h-0 flex-col bg-slate-900 text-slate-200 lg:flex-row" data-testid="project-settings">
      <Rail
        groups={groups}
        active={activeSection}
        crmTab={crmTab ?? crmTabShown}
        onSelect={setActiveSection}
        onSelectCrmTab={openCrmTab}
        back={onBack ? { label: project.name, onBack } : null}
        search={
          <SettingsSearchInput
            value={search.query}
            onChange={search.setQuery}
            results={search.results}
            onOpen={openSearchResult}
            listId={search.listId}
            activeIndex={search.activeIndex}
            onActiveIndex={search.setActiveIndex}
          />
        }
        results={search.results && (
          <SettingsSearchResults
            query={search.query}
            results={search.results}
            onOpen={openSearchResult}
            listId={search.listId}
            activeIndex={search.activeIndex}
            onActiveIndex={search.setActiveIndex}
            openedId={search.openedId}
          />
        )}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* The CRM and the widget's form lay out their own page: a scrolling
            body, and (the widget's) a flush Save-bar footer. */}
        <div ref={contentRef} className="min-h-0 flex-1">
          {OWN_LAYOUT_SECTIONS.has(activeSection) ? renderSection() : (
            <div className="h-full overflow-y-auto">
              <div className={WIDE_SECTIONS.has(activeSection) ? PAGE_WIDE : PAGE}>
                {activeItem && <PageHeader title={activeItem.label} purpose={activeItem.purpose} />}
                {renderSection()}
              </div>
            </div>
          )}
        </div>

        {/* The project record's Save bar — General, Preview, Jobs and Deploy edits. */}
        {(hasChanges || saved || saveError) && (
          <footer className="shrink-0 border-t border-slate-700/70 bg-slate-900 px-5 py-3 lg:px-10" data-testid="project-settings-save-bar">
            <div className={`flex flex-wrap items-center gap-2 ${WIDE_SECTIONS.has(activeSection) ? 'max-w-6xl' : 'max-w-4xl'}`}>
              {saveError ? (
                <p className="min-w-0 flex-1 text-xs text-rose-300" role="alert">{saveError}</p>
              ) : (
                <span className={`min-w-0 flex-1 text-xs ${saved ? 'text-emerald-300' : 'text-slate-300'}`} role="status">
                  {saved ? t('changesSaved') : t('unsavedChanges')}
                </span>
              )}
              {!saved && (
                <span className="ml-auto flex items-center gap-2">
                  <EditorButton onClick={resetForm} disabled={saving}>{t('reset')}</EditorButton>
                  <EditorButton primary busy={saving} onClick={handleSave} disabled={saving}>
                    {saving ? t('saving') : t('saveChanges')}
                  </EditorButton>
                </span>
              )}
            </div>
          </footer>
        )}
      </div>

      {/* Delete-project confirmation — type-the-name (irreversible, uncascaded). */}
      {pendingDelete && (
        <DeleteProjectModal
          projectName={project.name}
          onConfirm={handleConfirmDelete}
          onCancel={() => setPendingDelete(false)}
        />
      )}
    </div>
  );
};

/**
 * A rail entry's look — the CRM settings' rail. `open`: the CRM while one of
 * its pages (listed under it) is the one marked.
 */
const railItemClass = (state: 'selected' | 'open' | 'idle', nested = false) =>
  `shrink-0 whitespace-nowrap rounded-lg px-3 text-left text-sm transition-colors ${nested ? 'py-1.5' : 'py-1.5 lg:py-2'} ${
    state === 'selected' ? 'bg-slate-700/70 font-semibold text-slate-100'
      : state === 'open' ? 'text-slate-100 hover:bg-slate-800'
        : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
  }`;

/**
 * The sections, grouped. A vertical list beside the page; on a phone, one
 * strip across the top (the group names drop out there). While the CRM is
 * open its pages are listed under it (wide screens only — on a phone the CRM
 * keeps its own strip).
 */
const Rail: React.FC<{
  groups: RailGroup[];
  active: ProjectSettingsSection;
  crmTab: CrmTab | null;
  onSelect: (section: ProjectSettingsSection) => void;
  onSelectCrmTab: (tab: CrmTab) => void;
  back: { label: string; onBack: () => void } | null;
  /** The search box, over the sections. */
  search: React.ReactNode;
  /** While searching, the hits, drawn in place of the sections. */
  results: React.ReactNode;
}> = ({ groups, active, crmTab, onSelect, onSelectCrmTab, back, search, results }) => (
  <nav
    aria-label="Project settings"
    className="flex shrink-0 flex-col border-b border-slate-700/70 lg:w-52 lg:overflow-y-auto lg:border-b-0 lg:border-r"
  >
    {back && (
      <button
        type="button"
        onClick={back.onBack}
        className="flex min-w-0 items-center gap-2 px-6 pt-4 text-sm font-semibold text-slate-100 transition-colors hover:text-blue-200 lg:pt-5"
      >
        <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden />
        <span className="truncate">{back.label}</span>
      </button>
    )}
    <div className="px-3 pt-3 lg:pt-5">{search}</div>
    {results ? <div className="px-3 py-2 lg:py-3">{results}</div> : (
      <div className="flex gap-1 overflow-x-auto px-3 py-2 [scrollbar-width:none] lg:flex-col lg:gap-0 lg:overflow-x-visible lg:pb-5 lg:pt-3">
        {groups.map((group, i) => (
          <React.Fragment key={group.heading ?? `group-${i}`}>
            {group.heading ? (
              <div
                role="presentation"
                className={`hidden px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 lg:block ${i > 0 ? 'mt-5 border-t border-slate-700/70 pt-5' : ''}`}
              >
                {group.heading}
              </div>
            ) : (
              <div className="hidden lg:mt-5 lg:block lg:border-t lg:border-slate-700/70 lg:pt-5" />
            )}
            {group.items.map((item) => {
              const isCrmOpen = item.id === 'crm' && active === 'crm';
              return (
                <React.Fragment key={item.id}>
                  <button
                    type="button"
                    onClick={() => onSelect(item.id)}
                    aria-current={active === item.id ? 'page' : undefined}
                    // The open CRM marks its page below, not itself.
                    className={railItemClass(isCrmOpen && crmTab ? 'open' : active === item.id ? 'selected' : 'idle')}
                  >
                    {item.label}
                  </button>
                  {isCrmOpen && (
                    <div role="group" aria-label="Sales & Support settings" className="hidden lg:mb-1 lg:ml-3 lg:block lg:border-l lg:border-slate-700/70 lg:pl-2">
                      {CRM_SETTINGS_GROUPS.map((crmGroup, g) => (
                        <div key={crmGroup.label} className={`flex flex-col ${g > 0 ? 'mt-3' : 'mt-1'}`}>
                          <div role="presentation" className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">{crmGroup.label}</div>
                          {crmGroup.tabs.map((tab) => (
                            <button
                              key={tab.id}
                              type="button"
                              onClick={() => onSelectCrmTab(tab.id)}
                              aria-current={crmTab === tab.id ? 'page' : undefined}
                              className={railItemClass(crmTab === tab.id ? 'selected' : 'idle', true)}
                            >
                              {tab.label}
                            </button>
                          ))}
                        </div>
                      ))}
                    </div>
                  )}
                </React.Fragment>
              );
            })}
          </React.Fragment>
        ))}
      </div>
    )}
  </nav>
);
