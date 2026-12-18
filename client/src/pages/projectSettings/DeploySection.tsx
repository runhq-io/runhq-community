import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus, Trash2, Rocket, GitBranch, Check, Wand2, Loader2, Sparkles, FlaskConical, ArrowRight } from 'lucide-react';
import type { DeployAudit, DeployEnvironment, DeploySuccessAction } from '@runhq/server-protocol';
import {
  DEPLOY_ENV_COLOR_PRESETS,
  DEFAULT_DEPLOY_ENV_COLOR,
  closesFinishedJobs,
  normalizeDeploySuccessAction,
  promotesTasks,
} from '@runhq/server-protocol';
import {
  DEPLOY_SETTINGS_TABS,
  STRUCTURE_TESTS_TASK_TITLE,
  blankDeployEnvironment,
  deployAuditInvalid,
  deployEnvInvalid,
  deployEnvNameMissing,
  deployEnvUrlInvalid,
  deployEnvironmentsFromSuggestion,
  newDeployEnvId,
  reorderDeployEnvironments,
  structureTestsTaskDescription,
  useHasPermission,
  type DeploySettingsTab,
} from '@runhq/ui';
import { useTodoStore } from '@/stores/todoStore';
import { taskLinkDestination } from '../../utils/taskLink';
import { useProjectRepo } from '../../hooks/useProjectRepo';
import { analyzeDeploySetup } from '../../api/projectSetupApi';
import { useAutoGrowTextarea } from '../../hooks/useAutoGrowTextarea';
import { anchorProps, focusAnchor, onAnchorRequested } from '../../components/chat/assistant/anchors';
import { SECTIONS, SettingsSection } from '../../components/settings/SettingsSection';
import { ListDetail, ListDetailPane, useListSelection } from '../../components/settings/ListDetail';
import { FormRow, Select, TEXTAREA, inputClass } from '../../components/settings/settingsForm';
import { EditorButton, PRIMARY_BUTTON, SECONDARY_BUTTON, SubTabs } from '../../components/users/crmControls';
import { DeployAuditsEditor } from './DeployAuditsEditor';
import { DeployEnvironmentHistory } from './DeployEnvironmentHistory';
import { DEPLOY_TAB_LABEL } from './deploySettingsTabs';

/**
 * Compact, theme-matched branch combobox: a normal text input (free-text so
 * CI-only branches that don't exist locally can still be typed) with a small
 * filterable suggestion list anchored below it. Type to filter; ↑/↓ to move,
 * Enter to pick the highlighted branch, Esc/blur to dismiss. Replaces the native
 * `<datalist>`, which rendered as an unstyled, oversized browser dropdown.
 */
const BranchCombobox: React.FC<{
  value: string;
  onChange: (value: string) => void;
  options: string[];
  placeholder?: string;
  invalid?: boolean;
}> = ({ value, onChange, options, placeholder, invalid }) => {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase();
    // Substring match; an exact match still shows (with a check) so typing the
    // full branch name doesn't make the suggestion vanish.
    const list = options.filter((o) => q === '' || o.toLowerCase().includes(q));
    return list.slice(0, 8);
  }, [value, options]);

  useEffect(() => { setHighlight(0); }, [value, open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const pick = (name: string) => { onChange(name); setOpen(false); };

  return (
    <div ref={rootRef} className="relative">
      <div className="relative">
        <GitBranch className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
        <input
          type="text"
          value={value}
          onChange={(e) => { onChange(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHighlight((h) => Math.min(h + 1, filtered.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((h) => Math.max(h - 1, 0)); }
            else if (e.key === 'Enter' && open && filtered[highlight]) { e.preventDefault(); pick(filtered[highlight]); }
            else if (e.key === 'Escape') { setOpen(false); }
          }}
          placeholder={placeholder}
          autoComplete="off"
          role="combobox"
          aria-expanded={open && filtered.length > 0}
          className={`${inputClass({ mono: true, invalid })} pl-8`}
        />
      </div>
      {open && filtered.length > 0 && (
        <ul
          role="listbox"
          className="absolute z-30 mt-1 max-h-56 w-full overflow-auto rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl"
        >
          {filtered.map((name, i) => (
            <li
              key={name}
              role="option"
              aria-selected={i === highlight}
              onMouseEnter={() => setHighlight(i)}
              onMouseDown={(e) => { e.preventDefault(); pick(name); }}
              className={`flex cursor-pointer items-center gap-2 px-3 py-1.5 font-mono text-xs ${
                i === highlight ? 'bg-slate-700/60 text-slate-100' : 'text-slate-300'
              }`}
            >
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              <span className="truncate">{name}</span>
              {value.trim().toLowerCase() === name.toLowerCase() && (
                <Check className="ml-auto h-3.5 w-3.5 text-blue-300" />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

/**
 * Multi-line, monospace editor for a deploy command. A deploy is often more
 * than one line — a build step followed by a publish step, an `export` ahead of
 * the real command, etc. — so this is a textarea, not a single-line input:
 * Enter inserts a newline (it never submits). It shows three rows by default so
 * it visibly reads as a multi-line field, and auto-grows to fit longer scripts
 * (up to a cap, then scrolls). The whole string is handed to the deploy shell
 * as-is (`shell -lc`), where newlines separate commands.
 */
const CommandTextarea: React.FC<{
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  testId?: string;
}> = ({ value, onChange, placeholder, testId }) => {
  const ref = useRef<HTMLTextAreaElement>(null);
  // All entered lines show without an inner scrollbar until the max-height cap
  // is hit; the CSS `min-h` floors it at the default three-row height so
  // short/empty commands still read as multi-line.
  useAutoGrowTextarea(ref, value);

  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      rows={3}
      spellCheck={false}
      data-testid={testId}
      className={`${TEXTAREA} max-h-48 min-h-[4.75rem] w-full resize-y overflow-y-auto font-mono !text-xs leading-relaxed`}
    />
  );
};

/**
 * Compact color picker for a deploy environment. This color identifies the
 * environment everywhere its deploy status shows — the "rocket" badge on
 * `deployed:<env>` jobs/tickets in the job list, ticket detail, the Deploy tab,
 * and the public feedback board. A row of curated preset swatches plus a native
 * color input for a fully custom hex; the selected swatch gets a ring.
 */
const EnvColorPicker: React.FC<{
  value: string | undefined;
  onChange: (color: string) => void;
}> = ({ value, onChange }) => {
  const current = (value || DEFAULT_DEPLOY_ENV_COLOR).toLowerCase();
  const isPreset = DEPLOY_ENV_COLOR_PRESETS.some((c) => c.toLowerCase() === current);
  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      {DEPLOY_ENV_COLOR_PRESETS.map((color) => {
        const selected = color.toLowerCase() === current;
        return (
          <button
            key={color}
            type="button"
            onClick={() => onChange(color)}
            title={color}
            aria-label={`Use ${color}`}
            aria-pressed={selected}
            className={`w-5 h-5 rounded-full border transition-transform hover:scale-110 ${
              selected ? 'ring-2 ring-offset-2 ring-offset-slate-800 ring-slate-200 border-transparent' : 'border-black/30'
            }`}
            style={{ backgroundColor: color }}
          />
        );
      })}
      {/* Native picker for a fully custom hex. The swatch shows the custom color
          (with a ring when no preset matches) and opens the OS color dialog. */}
      <label
        title="Custom color"
        className={`relative w-5 h-5 rounded-full border cursor-pointer overflow-hidden ${
          !isPreset ? 'ring-2 ring-offset-2 ring-offset-slate-800 ring-slate-200 border-transparent' : 'border-slate-500'
        }`}
        style={{ background: isPreset ? 'conic-gradient(#f87171,#facc15,#34d399,#38bdf8,#c084fc,#f87171)' : current }}
      >
        <input
          type="color"
          value={/^#[0-9a-f]{6}$/i.test(current) ? current : DEFAULT_DEPLOY_ENV_COLOR}
          onChange={(e) => onChange(e.target.value)}
          className="absolute inset-0 opacity-0 cursor-pointer"
          aria-label="Custom environment color"
        />
      </label>
    </div>
  );
};

/**
 * Per-environment deploy configuration editor (Project Settings → Deploy).
 * Controlled: the parent owns the environments array and persists it via the
 * shared project save bar. Each environment names a branch + deploy command and
 * optionally auto-advances tasks linked to merged tickets on a successful deploy.
 *
 * The environments are one list-and-detail card ({@link ListDetail}): every
 * environment a row in the rail — its order is its deploy priority, reordered
 * right there — and the selected one's form beside it, so a project with
 * several environments never stacks several long forms. Then the Audits card
 * ({@link DeployAuditsEditor}: the agent reviews a deploy runs after its
 * tests, same draft and Save bar), then the Automation card the page hands in (what runs by itself around a deploy), then the Tests
 * card that hands the test suite's tidying to an agent.
 */

/**
 * Mint an environment id. Exported so the assistant's `save_deploy_environments`
 * tags the rows it saves exactly as this editor would — one minting rule
 * (`newDeployEnvId`, shared with the app's Deploy settings), so an environment
 * created by any path is indistinguishable in deploy history.
 */
export const newEnvId = newDeployEnvId;


interface DeploySectionProps {
  /** The tab on show — the page owns it, so `?tab=` and deep links reach it. */
  tab: DeploySettingsTab;
  onTabChange: (tab: DeploySettingsTab) => void;
  projectId: string;
  /** Owning workspace id — used to deep-link a freshly-created task. */
  serverId: string;
  environments: DeployEnvironment[];
  onChange: (environments: DeployEnvironment[]) => void;
  /** The deploy config's audits — the same draft as `environments`, saved by the same Save bar. Order = run order. */
  audits: DeployAudit[];
  onAuditsChange: (audits: DeployAudit[]) => void;
  /** The project's base branch — what an environment with a blank Branch deploys (deployEnvironmentBranch). */
  baseBranch?: string | null;
  /** The environments as stored (not the draft): each one's History refetches when its stored row changes. */
  storedEnvironments?: DeployEnvironment[];
  /**
   * The Automation card (Deploy after merging, Fix failed deploys). It saves as
   * it changes, apart from this section's Save-bar form, so the page builds it;
   * it gets `openEnvironment` to point at an environment on the Environments tab.
   */
  automation?: (openEnvironment: (environmentId: string) => void) => React.ReactNode;
}

export const DeploySection: React.FC<DeploySectionProps> = ({
  tab,
  onTabChange,
  projectId,
  serverId,
  environments,
  onChange,
  audits,
  onAuditsChange,
  baseBranch,
  storedEnvironments,
  automation,
}) => {
  // An environment's history is read behind the permission that edits it (as deploy history is).
  const canManage = useHasPermission('manage_project');
  const { fetchBranches } = useProjectRepo(projectId);
  // The "find & structure tests" ticket is filed by project: the workspace
  // picks the project's ticket list (projectTicketList on the server).
  const createTodo = useTodoStore((s) => s.createTodo);
  const requestViewTask = useTodoStore((s) => s.requestViewTask);
  // Known branch names, used to populate the Branch autosuggest. Best-effort:
  // an unlinked/empty repo just yields no suggestions (the field stays free-text
  // so CI-only branches that don't exist locally can still be entered).
  const [branchNames, setBranchNames] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetchBranches()
      .then((data) => {
        if (cancelled || !data) return;
        const names = (data.branches ?? [])
          .map((b: any) => (typeof b === 'string' ? b : b?.name))
          .filter((n): n is string => typeof n === 'string' && n.length > 0);
        // Surface the current branch first if it isn't already in the list.
        if (data.current && !names.includes(data.current)) names.unshift(data.current);
        setBranchNames(names);
      })
      .catch(() => { if (!cancelled) setBranchNames([]); });
    return () => { cancelled = true; };
  }, [fetchBranches]);

  // An environment's array position IS its deploy rank: the backend
  // (`todoStatusRank`) promotes tasks up from `merged` or any lower-ranked
  // environment, so reordering in the rail changes which supersedes which.
  const reorder = useCallback((orderedIds: string[]) => {
    onChange(reorderDeployEnvironments(environments, orderedIds));
  }, [environments, onChange]);

  const [selectedId, select] = useListSelection(environments.map((env) => env.id));
  // The Automation tab's "Open <environment>": select it on the Environments
  // tab and bring the list into view.
  const openEnvironment = useCallback((id: string) => {
    select(id);
    onTabChange('environments');
    void focusAnchor('deploy-environments');
  }, [select, onTabChange]);
  // The assistant pointing at the environments list (a tool that needs one)
  // brings its tab up, so the anchor is mounted for the highlight.
  useEffect(() => onAnchorRequested((id) => {
    if (id === 'deploy-environments') onTabChange('environments');
  }), [onTabChange]);

  const patch = useCallback((id: string, updates: Partial<DeployEnvironment>) => {
    onChange(environments.map((env) => (env.id === id ? { ...env, ...updates } : env)));
  }, [environments, onChange]);

  const remove = useCallback((id: string) => {
    onChange(environments.filter((env) => env.id !== id));
  }, [environments, onChange]);

  const add = useCallback(() => {
    // Each new environment gets a distinct default color (the preset palette
    // cycled), so the deploy badges are visually separable out of the box.
    const env = blankDeployEnvironment(environments.length);
    onChange([...environments, env]);
    select(env.id);
  }, [environments, onChange, select]);

  // Magic wand: investigate the repo and propose deploy environment(s). Detected
  // environments are APPENDED (never replacing existing config) for the user to
  // review, edit, and save.
  const [wandBusy, setWandBusy] = useState(false);
  const [wandNote, setWandNote] = useState<string | null>(null);
  const [wandError, setWandError] = useState<string | null>(null);

  // "Find & structure existing tests" — a setup-time task asking an agent to
  // discover the repo's tests and reorganize them to a convention. The optional
  // free-text describes the expected structure; blank → agent best-practice.
  const [structureOpen, setStructureOpen] = useState(false);
  const [structureDesc, setStructureDesc] = useState('');
  const [structureBusy, setStructureBusy] = useState(false);
  // The task created by the last "find & structure tests" run, so we can deep-link
  // straight to it (id → the todo channel + `?todo=`). null until one is created.
  const [structureTaskId, setStructureTaskId] = useState<string | null>(null);

  const createStructureTask = useCallback(async () => {
    if (structureBusy) return;
    setStructureBusy(true);
    try {
      const description = structureTestsTaskDescription(structureDesc);
      const todoId = await createTodo({ projectId, title: STRUCTURE_TESTS_TASK_TITLE, description, origin: 'deploy' });
      setStructureTaskId(todoId);
      setStructureDesc('');
      setStructureOpen(false);
      // Open it straight away — the next step is assigning it, not finding it.
      if (todoId) requestViewTask(todoId);
    } finally {
      setStructureBusy(false);
    }
  }, [structureBusy, structureDesc, createTodo, requestViewTask, projectId]);

  // In-app deep link to the created ticket: the list the workspace filed it in,
  // with `?todo=` (see taskLink.ts).
  const structureTaskChannelId = useTodoStore((s) => (structureTaskId ? s.todos.get(structureTaskId)?.channelId ?? null : null));
  const structureTaskPath = structureTaskId && serverId
    ? taskLinkDestination({ serverId, taskId: structureTaskId, channelId: structureTaskChannelId })
    : null;

  const runMagicSetup = useCallback(async () => {
    if (wandBusy) return;
    setWandBusy(true);
    setWandError(null);
    setWandNote(null);
    try {
      const suggestion = await analyzeDeploySetup(projectId);
      if (suggestion.environments.length === 0) {
        setWandError(suggestion.rationale || 'Could not determine how this project is deployed.');
        return;
      }
      // Distinct default color per detected env, continuing past existing ones.
      const additions = deployEnvironmentsFromSuggestion(suggestion, environments.length);
      onChange([...environments, ...additions]);
      select(additions[0].id);
      const confidence = suggestion.confidence === 'high' ? '' : ` (${suggestion.confidence} confidence — double-check the command)`;
      setWandNote(`${suggestion.rationale || 'Added a suggested deploy environment — review and save.'}${confidence}`);
    } catch (err) {
      setWandError(err instanceof Error ? err.message : 'Automatic setup failed.');
    } finally {
      setWandBusy(false);
    }
  }, [wandBusy, projectId, environments, onChange, select]);

  const multiple = environments.length >= 2;
  const selected = environments.find((env) => env.id === selectedId) ?? null;
  const selectedIndex = selected ? environments.indexOf(selected) : -1;

  const autoDetect = (primary: boolean) => (
    <button
      type="button"
      onClick={runMagicSetup}
      disabled={wandBusy}
      title="Read the code and suggest how this project deploys"
      data-testid="magic-setup-deploy"
      className={primary ? PRIMARY_BUTTON : SECONDARY_BUTTON}
    >
      {wandBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wand2 className="h-3.5 w-3.5" />}
      {wandBusy ? 'Investigating…' : 'Auto-detect'}
    </button>
  );

  // In the rail, under its "Environments" heading, "Add" says enough.
  const addButton = (primary: boolean, label = 'Add environment') => (
    <button type="button" onClick={add} title="Add environment" className={primary ? PRIMARY_BUTTON : SECONDARY_BUTTON}>
      <Plus className="h-3.5 w-3.5" /> {label}
    </button>
  );

  const wandLines = (
    <>
      {wandNote && (
        <p className="flex items-start gap-2 text-xs text-blue-200">
          <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>{wandNote}</span>
        </p>
      )}
      {wandError && (
        <p className="text-xs text-amber-300" data-testid="magic-setup-deploy-error">{wandError}</p>
      )}
    </>
  );

  const renderEnvironment = (env: DeployEnvironment, index: number) => {
    const nameMissing = deployEnvNameMissing(env);
    const urlInvalid = deployEnvUrlInvalid(env);
    const envName = env.name || 'this environment';
    const envColor = env.color || DEFAULT_DEPLOY_ENV_COLOR;
    const fieldId = (f: string) => `deploy-${env.id}-${f}`;
    return (
      <ListDetailPane
        icon={<Rocket className="h-4 w-4" style={{ color: envColor }} />}
        title={env.name.trim() || <span className="text-slate-400">New environment</span>}
        kind={multiple ? `Priority ${index + 1} of ${environments.length}` : undefined}
        testId="deploy-env-detail"
        actions={
          <button
            type="button"
            onClick={() => remove(env.id)}
            title="Remove environment"
            aria-label={`Remove ${envName}`}
            className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-rose-300"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        }
      >
        <FormRow label="Name" htmlFor={fieldId('name')}>
          <input
            id={fieldId('name')}
            type="text"
            value={env.name}
            onChange={(e) => patch(env.id, { name: e.target.value })}
            placeholder="production"
            aria-invalid={nameMissing}
            className={`${inputClass({ invalid: nameMissing })} sm:max-w-xs`}
          />
          {nameMissing && (
            <span className="basis-full text-xs text-rose-300">Needs a name — unnamed environments aren’t saved.</span>
          )}
        </FormRow>
        <FormRow label="Branch">
          <div className="w-full sm:max-w-xs">
            <BranchCombobox
              value={env.branch}
              onChange={(v) => patch(env.id, { branch: v })}
              options={branchNames}
              placeholder={baseBranch || 'main'}
            />
          </div>
        </FormRow>
        <FormRow
          label="URL"
          htmlFor={fieldId('url')}
          hint="Optional."
          help={<>Where this environment is live. Settings › SDK uses it to show whether the SDK is running on this environment.</>}
        >
          <input
            id={fieldId('url')}
            type="url"
            inputMode="url"
            value={env.url ?? ''}
            onChange={(e) => patch(env.id, { url: e.target.value })}
            placeholder="https://staging.example.com"
            aria-invalid={urlInvalid}
            data-testid="deploy-env-url"
            className={`${inputClass({ invalid: urlInvalid })} sm:max-w-sm`}
          />
          {urlInvalid && (
            <span className="basis-full text-xs text-rose-300">Not a web address. Use https://… or leave it empty.</span>
          )}
        </FormRow>
        <FormRow label="Color" hint="Tints its deploy badge.">
          <EnvColorPicker value={env.color} onChange={(color) => patch(env.id, { color })} />
        </FormRow>
        <FormRow label="Test command" hint="Must pass to deploy." stack>
          <CommandTextarea
            value={env.testCommand ?? ''}
            onChange={(v) => patch(env.id, { testCommand: v })}
            placeholder={'npm test'}
            testId="deploy-test-command"
          />
        </FormRow>
        <FormRow
          label="Deploy command"
          hint="In the project folder."
          help={<>Your project’s secrets are set as environment variables, plus <code>$DEPLOY_ENVIRONMENT</code> and <code>$DEPLOY_BRANCH</code>. Trigger and watch deploys from the Deploy tool.</>}
          stack
        >
          <CommandTextarea
            value={env.command}
            onChange={(v) => patch(env.id, { command: v })}
            placeholder={'npm run build\nnpm run deploy'}
            testId="deploy-command"
          />
        </FormRow>
        <FormRow
          label="After a deploy"
          htmlFor={fieldId('success')}
          stack
        >
          <Select
            id={fieldId('success')}
            value={normalizeDeploySuccessAction(env)}
            onChange={(e) => patch(env.id, { onDeploySuccess: e.target.value as DeploySuccessAction })}
            data-testid="deploy-on-success"
            className="w-full sm:max-w-sm"
          >
            <option value="none">Do nothing</option>
            <option value="promote">Promote tasks</option>
            <option value="promote_and_close">Promote tasks &amp; close finished jobs</option>
          </Select>
          <p className="text-xs text-slate-400">
            {promotesTasks(env) ? (
              <>
                Tasks at <Mono>merged</Mono>{index > 0 ? ' or an environment above' : ''} are promoted to{' '}
                <Mono>deployed → {envName}</Mono>
                {closesFinishedJobs(env) ? (
                  <>, and their jobs fully merged into <Mono>{env.branch || baseBranch || 'this branch'}</Mono> are closed automatically.</>
                ) : (
                  <>. Their jobs stay open.</>
                )}{' '}
                The widget shows <Mono>Deployed → {envName}</Mono> on their tickets.
              </>
            ) : (
              <>Tickets stay as they are — the widget never shows <Mono>Deployed → {envName}</Mono>.</>
            )}
          </p>
        </FormRow>
        {canManage && (
          <FormRow label="History" hint="Who changed what." stack>
            <DeployEnvironmentHistory
              projectId={projectId}
              environmentId={env.id}
              stored={storedEnvironments?.find((e) => e.id === env.id) ?? null}
            />
          </FormRow>
        )}
      </ListDetailPane>
    );
  };

  // A tab holding something the Save bar would drop or refuse says so on the
  // strip — its contents are out of sight on the other tabs.
  const tabs = DEPLOY_SETTINGS_TABS.map((id) => {
    const invalid = id === 'environments' ? environments.some(deployEnvInvalid)
      : id === 'audits' ? audits.some(deployAuditInvalid)
      : false;
    const count = id === 'environments' ? environments.length : id === 'audits' ? audits.length : 0;
    return {
      id,
      label: DEPLOY_TAB_LABEL[id],
      badge: invalid
        ? <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-rose-400 align-middle" aria-label="needs attention" data-testid={`deploy-tab-invalid-${id}`} />
        : count > 0 ? <span className="ml-1.5 text-xs font-normal tabular-nums text-slate-400">{count}</span> : undefined,
    };
  });

  return (
    <div className={SECTIONS}>
      <SubTabs
        label="Deploy settings"
        tabs={tabs}
        value={tab}
        onChange={onTabChange}
        testIdPrefix="deploy-tab-"
        className="-mt-2 border-b border-slate-700/70"
      />

      {tab === 'environments' && (environments.length === 0 ? (
        <SettingsSection title="Environments" action={autoDetect(true)}>
          <div className="flex flex-wrap items-center gap-3">
            <p className="flex-1 text-sm text-slate-400">No environments yet.</p>
            {addButton(false)}
          </div>
          {wandLines}
        </SettingsSection>
      ) : (
        <ListDetail
          label="Deploy environments"
          testId="deploy-environments"
          rootProps={anchorProps('deploy-environments')}
          selectedId={selectedId}
          onSelect={select}
          reorderHint="Drag to reorder, or press ↑/↓ — order sets deploy priority"
          reorderLabel={(name) => `Move ${name}`}
          toolbar={<>{addButton(false, 'Add')}{autoDetect(false)}</>}
          notice={(wandNote || wandError) && <div className="space-y-1">{wandLines}</div>}
          groups={[{
            id: 'environments',
            heading: 'Environments',
            hint: multiple ? 'Order is priority: a deploy promotes tasks from the environments above it.' : undefined,
            items: environments.map((env, index) => ({
              id: env.id,
              icon: <Rocket className="h-4 w-4" style={{ color: env.color || DEFAULT_DEPLOY_ENV_COLOR }} />,
              title: env.name.trim() || 'New environment',
              label: env.name.trim() || 'New environment',
              subtitle: (env.branch.trim() || baseBranch)
                ? <span className="inline-flex items-center gap-1 font-mono"><GitBranch className="h-3 w-3 shrink-0" aria-hidden />{env.branch.trim() || baseBranch}</span>
                : 'No branch',
              invalid: deployEnvInvalid(env),
              badge: multiple && (
                <span
                  data-testid="deploy-env-rank"
                  title={`Deploy priority ${index + 1} of ${environments.length}${index === 0 ? ' — lowest' : ''}`}
                  className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-slate-700/70 px-1.5 text-[11px] font-semibold tabular-nums text-slate-300"
                >
                  {index + 1}
                </span>
              ),
              testId: 'deploy-env-row',
            })),
            onReorder: reorder,
          }]}
        >
          {selected && renderEnvironment(selected, selectedIndex)}
        </ListDetail>
      ))}

      {tab === 'audits' && (
        <DeployAuditsEditor
          audits={audits}
          onChange={onAuditsChange}
          environments={environments}
          onOpenEnvironments={() => onTabChange('environments')}
        />
      )}

      {tab === 'automation' && automation?.(openEnvironment)}

      {tab === 'tests' && (
        <SettingsSection
          title="Tests"
          action={!structureOpen && (
            <EditorButton
              onClick={() => setStructureOpen(true)}
              title="Create a ticket to find and structure existing tests"
              data-testid="structure-tests-button"
            >
              <FlaskConical className="h-3.5 w-3.5" /> Find &amp; structure tests
            </EditorButton>
          )}
        >
          {structureOpen ? (
            <div className="space-y-2">
              <textarea
                value={structureDesc}
                onChange={(e) => setStructureDesc(e.target.value)}
                rows={3}
                spellCheck={false}
                aria-label="Expected structure"
                placeholder="The layout you expect, or leave blank for best practice — e.g. one *.test.ts beside each file, Vitest, JSON reporter"
                data-testid="structure-tests-desc"
                className={`${TEXTAREA} w-full resize-y`}
              />
              <div className="flex justify-end gap-2">
                <EditorButton onClick={() => setStructureOpen(false)}>Cancel</EditorButton>
                <EditorButton primary busy={structureBusy} onClick={createStructureTask} disabled={structureBusy} data-testid="structure-tests-create">
                  {structureBusy ? 'Creating…' : 'Create task'}
                </EditorButton>
              </div>
            </div>
          ) : structureTaskPath ? (
            <p className="text-sm text-slate-300" data-testid="structure-tests-done">
              Task created —{' '}
              <Link
                to={structureTaskPath}
                data-testid="structure-tests-link"
                className="inline-flex items-center gap-1 text-blue-300 hover:text-blue-200"
              >
                open it <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </p>
          ) : (
            <p className="text-sm text-slate-400">An agent organizes the suite so failed deploys say which test broke.</p>
          )}
        </SettingsSection>
      )}
    </div>
  );
};

/** A value as the deploy pipeline names it: a status, a branch. */
const Mono: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="font-mono text-slate-200">{children}</span>
);
