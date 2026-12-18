import { useEffect, useState, useCallback } from 'react';
import type { AgentEntity } from '@runhq/server-protocol';
import { useAgentEntityStore } from '@runhq/ui';
import { useReportDirty } from './AgentTabDirtyContext';
import { EditorButton } from '../users/crmControls';

interface Props {
  agent: AgentEntity;
}

export function AgentPromptTab({ agent }: Props) {
  const baseline = agent.systemPrompt || '';
  const [value, setValue] = useState(baseline);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => { setValue(agent.systemPrompt || ''); }, [agent.id, agent.systemPrompt]);

  const dirty = value !== baseline;
  useReportDirty('prompt', dirty);

  const handleSave = useCallback(async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await useAgentEntityStore.getState().updateEntity(agent.id, {
        systemPrompt: value.trim() || null,
      });
    } catch (err) {
      setSaveError(err instanceof Error && err.message ? err.message : 'Couldn’t save the prompt');
    } finally {
      setSaving(false);
    }
  }, [agent.id, value, dirty, saving]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (dirty && !saving) void handleSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dirty, saving, handleSave]);

  return (
    <div className="text-roomy flex h-full flex-col bg-slate-900">
      <div className="min-h-0 flex-1 px-4 pt-4 lg:px-6">
        <textarea
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="How this agent works, in your words…"
          aria-label="System prompt"
          className="h-full w-full resize-none rounded-xl border border-slate-700/70 bg-slate-800/50 px-5 py-4 font-mono text-xs leading-relaxed text-slate-200 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
        />
      </div>
      <div className="flex shrink-0 items-center gap-3 px-4 py-3 lg:px-6">
        <span className="mr-auto flex items-center gap-2 text-xs text-slate-400" role="status">
          {saveError ? <span className="text-rose-300" role="alert">{saveError}</span> : dirty ? 'Unsaved changes' : 'Saved'}
          <kbd className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-sans text-[11px] text-slate-400">⌘S</kbd>
        </span>
        <EditorButton primary busy={saving} onClick={handleSave} disabled={!dirty || saving}>
          Save
        </EditorButton>
      </div>
    </div>
  );
}
