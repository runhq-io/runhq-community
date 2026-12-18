import React from 'react';
import { Loader } from 'lucide-react';
import type { Project } from '@runhq/server-protocol';
import { useIsAdmin } from '@runhq/ui';
import { SettingsSection } from '../../components/settings/SettingsSection';
import { LinkButton, Said } from '../../components/settings/settingsForm';
import { useProjectGithub } from '../../hooks/useProjectGithub';
import { useProjectBaseBranch } from '../../hooks/useProjectBaseBranch';
import { AutoMergePeople } from './AutoMergePeople';
import { AutoToggle } from './AutoToggle';

/**
 * What runs by itself once a job's work is in a pull request: audit it, fix
 * what the audit finds, keep it mergeable, merge it, bring the local base
 * along. Lives in Jobs settings: these are what a job does after its coder
 * stops, not properties of the repository link. What happens after the merge
 * — deploying it, fixing the tests a deploy failed — is Deploy settings'
 * Automation card (DeployAutomationSection.tsx). All of it needs a linked
 * repository.
 */
export const AutomationSection: React.FC<{
  project: Project;
  onOpenGit: () => void;
}> = ({ project, onOpenGit }) => {
  const projectId = project.id;
  const { link, loading, setAutoAudit, setAutoFix, setAutoResolveConflicts, setAutoMerge, setAutoMergePeople, setAutoSyncBase } = useProjectGithub(projectId);
  // Auto-merge is an admin's call (the server refuses anyone else).
  const isAdmin = useIsAdmin();
  const { baseBranchOverride } = useProjectBaseBranch(projectId, !!link);
  const [error, setError] = React.useState<string | null>(null);

  if (loading) {
    return (
      <SettingsSection title="Automation">
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Loader className="h-4 w-4 animate-spin" /> Loading…
        </div>
      </SettingsSection>
    );
  }

  if (!link) {
    return (
      <SettingsSection title="Automation">
        <p className="text-sm text-slate-300">
          Audits and merging work on a linked GitHub repository.
        </p>
        <div>
          <LinkButton onClick={onOpenGit}>Link a repository</LinkButton>
        </div>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection title="Automation">
      {error && <Said error={error} />}
      <AutoToggle
        title="Audit pull requests"
        description="AI reviews each finished job’s pull request. The verdict shows on the PR."
        enabled={!!link.autoAuditEnabled}
        label="Auto-audit pull requests"
        onToggle={setAutoAudit}
        onError={setError}
      />
      <AutoToggle
        title="Fix what the audit finds"
        description={
          link.autoAuditEnabled
            ? 'Reopens the coder with the findings. Stops after a few rounds.'
            : 'Turn on audits first.'
        }
        enabled={!!link.autoFixEnabled}
        disabled={!link.autoAuditEnabled}
        label="Auto-start fix on audit issues"
        onToggle={setAutoFix}
        onError={setError}
      />
      <AutoToggle
        title="Resolve merge conflicts"
        description="Reopens the coder to rebase when the branch conflicts with its base — after a job finishes and whenever another PR moves the base. Stops after a few rounds."
        enabled={!!link.autoResolveConflictsEnabled}
        label="Auto-resolve merge conflicts"
        onToggle={setAutoResolveConflicts}
        onError={setError}
      />
      <AutoToggle
        title="Merge when ready"
        description={(
          link.autoAuditEnabled
            ? 'Merges a finished job’s pull request once its audit passes — for the people you choose.'
            : 'Merges a finished job’s pull request — for the people you choose.'
        ) + (isAdmin ? '' : ' Only admins can change this.')}
        enabled={!!link.autoMergeEnabled}
        disabled={!isAdmin}
        label="Auto-merge pull requests"
        onToggle={setAutoMerge}
        onError={setError}
      />
      {link.autoMergeEnabled && (
        <div className="border-l border-slate-700/70 pl-4">
          <AutoMergePeople
            projectId={projectId}
            userIds={link.autoMergeUserIds ?? []}
            appUserIds={link.autoMergeAppUserIds ?? []}
            disabled={loading || !isAdmin}
            onChange={(next) => { setError(null); return setAutoMergePeople(next); }}
            onError={setError}
          />
        </div>
      )}
      <AutoToggle
        title={`Update local ${baseBranchOverride ?? link.defaultBranch} after merging`}
        description="When uncommitted or unpushed work in this workspace’s checkout blocks pulling a merge, the job’s coder reconciles it and pushes."
        enabled={!!link.autoSyncBaseEnabled}
        label="Auto-sync local base branch"
        onToggle={setAutoSyncBase}
        onError={setError}
      />
    </SettingsSection>
  );
};
