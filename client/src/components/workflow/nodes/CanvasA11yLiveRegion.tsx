import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useWorkflowStateStore } from '../../../stores/useWorkflowStateStore';
import { runtimeStateToA11yKey } from './nodeRuntimeClass';
import { useCanvasChannelId } from '../CanvasRuntimeContext';

/**
 * Visually-hidden ARIA live region. Subscribes to per-channel state and
 * announces every transition in the form `"{nodeLabel} {state}"`. The
 * `nodeLabel` is the raw nodeId by default; FlowCanvas may pass a richer
 * label resolver via the `labelOf` prop when available.
 *
 * `aria-live="polite"` matches the spec — announcements are not urgent
 * enough to interrupt a screen reader's current utterance.
 */
export function CanvasA11yLiveRegion({
  labelOf = (nodeId) => nodeId,
}: {
  labelOf?: (nodeId: string) => string;
}) {
  const { t } = useTranslation('workflowCanvas');
  const channelId = useCanvasChannelId();
  const inner = useWorkflowStateStore(s => (channelId ? s.byChannel.get(channelId) : undefined));
  const prevRef = useRef<Map<string, string>>(new Map());
  const messageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!inner) return;
    const lines: string[] = [];
    const prev = prevRef.current;
    for (const [nodeId, state] of inner) {
      if (prev.get(nodeId) !== state) {
        lines.push(t('canvas.announcement', {
          nodeLabel: labelOf(nodeId),
          state: t(runtimeStateToA11yKey(state)),
        }));
        prev.set(nodeId, state);
      }
    }
    if (lines.length > 0 && messageRef.current) {
      messageRef.current.textContent = lines.join('. ');
    }
  }, [inner, labelOf, t]);

  return (
    <div
      ref={messageRef}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="sr-only"
    />
  );
}
