import { useCallback, useRef, useState } from 'react';
import { Pin, PinOff, Trash2, X } from 'lucide-react';
import { ToolAgentChat } from '@/components/ToolAgentChat';

const buildUrl = (path: string): string =>
  (window as any).server?.connection?.buildUrl?.(path) ?? path;
const getHeaders = (contentType?: string): HeadersInit =>
  (window as any).server?.connection?.getHeaders?.(contentType) ?? {};

export interface AgentEditorChatPanelProps {
  agentEntityId: string;
  channelId: string;
  chatPinned: boolean;
  chatDrawerOpen: boolean;
  canvasDirty: boolean;
  expectedWorkflowVersion: number | null;
  onChatPinToggle: (pinned: boolean) => void;
  onClose: () => void;
  onClearThread: () => void;
}

export function AgentEditorChatPanel({
  agentEntityId,
  channelId,
  chatPinned,
  canvasDirty,
  expectedWorkflowVersion,
  onChatPinToggle,
  onClose,
  onClearThread,
}: AgentEditorChatPanelProps) {
  const [warning, setWarning] = useState<string | null>(null);
  const warningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showWarning = useCallback((msg: string) => {
    setWarning(msg);
    if (warningTimerRef.current) clearTimeout(warningTimerRef.current);
    warningTimerRef.current = setTimeout(() => setWarning(null), 4000);
  }, []);

  const onSendInterceptor = useCallback(async (text: string): Promise<void> => {
    if (canvasDirty) {
      showWarning('Save the graph first, then send.');
      throw new Error('canvas_dirty');
    }

    const res = await fetch(
      buildUrl(`/api/agent-entities/${agentEntityId}/editor-chat/messages`),
      {
        method: 'POST',
        headers: getHeaders('application/json'),
        body: JSON.stringify({
          message: text,
          canvasDirty,
          expectedWorkflowVersion,
        }),
      },
    );

    if (res.status === 409) {
      showWarning('The graph changed elsewhere. Reload, then send again.');
      throw new Error('version_conflict');
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => 'Unknown error');
      showWarning(`Couldn’t send: ${errText}`);
      throw new Error(`send_failed:${res.status}`);
    }
  }, [agentEntityId, canvasDirty, expectedWorkflowVersion, showWarning]);

  const handleClear = useCallback(() => {
    if (!window.confirm('Clear this chat? This can’t be undone.')) return;
    onClearThread();
  }, [onClearThread]);

  return (
    <div className="flex h-full flex-col border-r border-slate-700/70 bg-slate-900 shadow-xl">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-slate-700/70 pl-4 pr-2">
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">Edit with chat</span>

        <button
          type="button"
          onClick={() => onChatPinToggle(!chatPinned)}
          className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
            chatPinned
              ? 'text-blue-300 hover:bg-slate-800'
              : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
          }`}
          title={chatPinned ? 'Unpin chat panel' : 'Pin chat panel'}
          aria-label={chatPinned ? 'Unpin chat panel' : 'Pin chat panel'}
          aria-pressed={chatPinned}
        >
          {chatPinned ? <Pin className="h-3.5 w-3.5" /> : <PinOff className="h-3.5 w-3.5" />}
        </button>

        <button
          type="button"
          onClick={handleClear}
          className="flex h-8 w-8 items-center justify-center rounded-lg transition-colors text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          title="Clear chat history"
          aria-label="Clear chat history"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>

        {!chatPinned && (
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg transition-colors text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            title="Close chat panel"
            aria-label="Close chat panel"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {warning && (
        <p role="alert" className="shrink-0 border-b border-amber-700/40 bg-amber-950/40 px-4 py-2 text-xs text-amber-200">
          {warning}
        </p>
      )}

      {/* Chat — use channelId as agentId so message history is keyed to this
          editor channel; customSendHandler overrides the default start/resume
          agent flow with a REST POST to the editor-chat endpoint. */}
      <div className="flex-1 min-h-0">
        <ToolAgentChat
          agentId={channelId}
          customSendHandler={onSendInterceptor}
        />
      </div>
    </div>
  );
}
