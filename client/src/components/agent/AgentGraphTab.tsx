import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { filenameFromContentDisposition, type AgentEntity } from '@runhq/server-protocol';
import { useWorkflowStore } from '@/stores/workflowStore';
import { WorkflowEditor, type WorkflowEditorHandle } from '@/components/workflow/WorkflowEditor';
import { NodePaletteModal } from '@/components/workflow/NodePaletteModal';
import { CanvasRuntimeProvider } from '@/components/workflow/CanvasRuntimeContext';
import { useReportDirty } from './AgentTabDirtyContext';
import { useIsMobile } from '@/hooks/useIsMobile';

const buildUrl = (path: string): string =>
  (window as any).server?.connection?.buildUrl?.(path) ?? path;
const getHeaders = (contentType?: string): HeadersInit =>
  (window as any).server?.connection?.getHeaders?.(contentType) ?? {};

interface Props {
  agent: AgentEntity;
  /** Called whenever the loaded workflow's version changes (or becomes null). */
  onWorkflowVersionChange?: (version: number | null) => void;
}

export function AgentGraphTab({ agent, onWorkflowVersionChange }: Props) {
  const { t } = useTranslation('agents');
  const wf = useWorkflowStore(s => s.agentWorkflows.get(agent.id));
  const fetchAgentWorkflow = useWorkflowStore(s => s.fetchAgentWorkflow);
  const saveAgentWorkflow = useWorkflowStore(s => s.saveAgentWorkflow);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const editorRef = useRef<WorkflowEditorHandle>(null);
  const isMobile = useIsMobile();

  useReportDirty('graph', dirty);

  useEffect(() => { fetchAgentWorkflow(agent.id); }, [agent.id, fetchAgentWorkflow]);

  // Surface the current workflow version to the parent so it can pass it as
  // expectedWorkflowVersion when posting to the editor-chat endpoint.
  useEffect(() => {
    onWorkflowVersionChange?.(wf?.version ?? null);
  }, [wf?.version, onWorkflowVersionChange]);

  const handleExport = async () => {
    // window.open() can't attach the Authorization header, so the server
    // rejects the navigation with "Token required". Fetch with auth and
    // trigger a client-side download via Blob, honoring the
    // content-disposition filename the server returns.
    const res = await fetch(buildUrl(`/api/agent-entities/${agent.id}/workflow/export`), {
      headers: getHeaders(),
    });
    if (!res.ok) {
      console.error('export failed', res.status, await res.text());
      return;
    }
    const blob = await res.blob();
    const filename =
      filenameFromContentDisposition(res.headers.get('content-disposition')) ?? `agent-${agent.id}-workflow.json`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleImport = async () => {
    return new Promise<void>((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json,application/json';
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) { resolve(); return; }
        try {
          const text = await file.text();
          const res = await fetch(buildUrl(`/api/agent-entities/${agent.id}/workflow/import`), {
            method: 'POST',
            headers: getHeaders('application/json'),
            body: text,
          });
          if (!res.ok) { reject(new Error('Import failed: ' + await res.text())); return; }
          await fetchAgentWorkflow(agent.id);
          resolve();
        } catch (err) { reject(err); }
      };
      input.click();
    });
  };

  // Cmd/Ctrl-S from the Graph tab triggers Save via the editor's imperative
  // handle. The Save menu item inside the floating toolbar covers click flows;
  // this keeps the keyboard shortcut working at the tab level even when the
  // canvas is not focused.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (dirty && !saving && editorRef.current) {
          setSaving(true);
          editorRef.current.triggerSave().finally(() => setSaving(false));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dirty, saving]);

  if (!wf) return <div className="p-6 text-sm text-slate-400">Loading…</div>;

  return (
    <div className="h-full flex flex-col">
      {isMobile && (
        <div className="px-3 py-1.5 bg-amber-900/30 border-b border-amber-700/40 text-amber-300 text-xs shrink-0">
          {t('mobileGraphBanner')}
        </div>
      )}
      <div className="flex-1 min-h-0">
        {/* Agent graphs are templates, not live channel runs — null channelId
            short-circuits runtime subscription and yields idle state. */}
        <CanvasRuntimeProvider channelId={null}>
          <WorkflowEditor
            ref={editorRef}
            definition={wf.definition}
            agentId={agent.id}
            homePath={agent.startingFolder ?? undefined}
            onSave={(def) => saveAgentWorkflow(agent.id, def)}
            onExport={handleExport}
            onImport={handleImport}
            onDirtyChange={setDirty}
            onAddNodeRequest={() => setPaletteOpen(true)}
            hidePalette
            inspectorWhenSelectedOnly
          />
        </CanvasRuntimeProvider>
      </div>
      <NodePaletteModal
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onAddNode={(node) => editorRef.current?.addNode(node)}
      />
    </div>
  );
}
