/**
 * GettingStartedPanel — what an empty workspace shows instead of nothing.
 *
 * It used to be a list of four buttons, which answered "what CAN I do here"
 * but not "what should I do first" — and the honest answer to the second
 * question is: describe what you want, and watch it get built. So the prompt
 * composer IS the panel now, and the four buttons are the alternatives
 * underneath it for people who already know what they want (an existing repo,
 * an empty folder, a teammate, a custom agent).
 */
import type { ReactNode } from 'react';
import { Bot, FolderPlus, Github, UserPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { BuildPromptComposer } from '@/components/build/BuildPromptComposer';
import { useBuildLaunch } from '@/components/build/useBuildLaunch';
import type { NewProjectMode } from '@/components/build/createProjectEvent';

interface GettingStartedPanelProps {
  isAdmin: boolean;
  onCreateProject: (mode: NewProjectMode) => void;
  onCreateAgent: () => void;
  onInviteMember: () => void;
}

export function GettingStartedPanel({
  isAdmin,
  onCreateProject,
  onCreateAgent,
  onInviteMember,
}: GettingStartedPanelProps) {
  const { t } = useTranslation('welcome');
  const { launch, launching, error } = useBuildLaunch();

  // Only admins can create projects, so only admins can start a build. A member
  // dropped into an empty workspace gets the one action that is theirs to take.
  const alternatives = [
    isAdmin && {
      key: 'github',
      icon: <Github className="w-4 h-4 text-blue-400" />,
      label: t('buildImportInstead'),
      onClick: () => onCreateProject('github'),
    },
    isAdmin && {
      key: 'blank',
      icon: <FolderPlus className="w-4 h-4 text-blue-400" />,
      label: t('buildBlankInstead'),
      onClick: () => onCreateProject('blank'),
    },
    isAdmin && {
      key: 'agent',
      icon: <Bot className="w-4 h-4 text-emerald-400" />,
      label: t('buildAgentInstead'),
      onClick: onCreateAgent,
    },
    {
      key: 'invite',
      icon: <UserPlus className="w-4 h-4 text-violet-400" />,
      label: t('buildInviteInstead'),
      onClick: onInviteMember,
    },
  ].filter(Boolean) as { key: string; icon: ReactNode; label: string; onClick: () => void }[];

  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="min-h-full flex flex-col items-center justify-center px-4 py-8">
          {isAdmin && (
            <BuildPromptComposer
              onLaunch={launch}
              submitting={launching}
              error={error}
              autoFocus
            />
          )}

          <div className={`w-full max-w-2xl ${isAdmin ? 'mt-8 pt-6 border-t border-slate-800' : ''}`}>
            <div className="flex flex-wrap gap-2 justify-center">
              {alternatives.map((a) => (
                <button
                  key={a.key}
                  onClick={a.onClick}
                  disabled={launching}
                  className="flex items-center gap-2 px-3.5 py-2 rounded-lg border border-slate-700/70 bg-slate-800/40 text-sm text-slate-300 hover:border-slate-600 hover:bg-slate-800 hover:text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {a.icon}
                  {a.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
