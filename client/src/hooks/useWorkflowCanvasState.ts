import { useEffect } from 'react';
import { useWorkflowStateStore, type NodeRuntimeState } from '../stores/useWorkflowStateStore';
import { useWorkflowStore } from '../stores/workflowStore';
import { recordEdgeTraversal } from '../components/workflow/edges/AnimatedEdge';

/**
 * URL helpers — same shape used by the workflow store. Routes WS / REST
 * traffic to the active Fly server with the per-workspace bearer token.
 */
const buildUrl = (path: string): string =>
  (window as any).server?.connection?.buildUrl?.(path) ?? path;
const getHeaders = (contentType?: string): HeadersInit =>
  (window as any).server?.connection?.getHeaders?.(contentType) ?? {};

const LAG_REST_PAGE_LIMIT = 500;

/**
 * Connect a channel to the canvas-state store. Mounts the WS subscription
 * (with the store's current per-(channel,run) high-water marks for replay),
 * processes incoming frames, and recovers gracefully on a lag-disconnect by
 * REST-backfilling the gap and re-subscribing.
 *
 * Returns nothing — consumers read state from the store directly via
 * `useWorkflowStateStore(s => s.byChannel.get(channelId)?.get(nodeId))`.
 */
/**
 * Map a persisted step status to its runtime-state-store equivalent so the
 * REST-bootstrap path produces the same visual node decoration as the live
 * WS event stream.
 */
function stepStatusToRuntimeState(status: string): NodeRuntimeState {
  switch (status) {
    case 'completed': return 'success';
    case 'failed':    return 'error';
    case 'running':   return 'running';
    case 'queued':    return 'pending';
    case 'skipped':   return 'skipped';
    default:          return 'idle';
  }
}

export function useWorkflowCanvasState(channelId: string | null, jobId?: string | null): void {
  useEffect(() => {
    if (!channelId) return;
    const api = window.server?.jobs;
    if (!api) return;

    const store = useWorkflowStateStore;

    // REST-bootstrap from the latest run's persisted steps.
    //
    // The WS subscription below replays nothing on a first-time subscribe
    // (server policy — empty `lastSeenSeq` means no historical replay), so
    // if the user opens the Graph tab AFTER a run finished — or reloads
    // the page — node colors would stay at the default "idle" decoration
    // even when the run failed. Without this seed, a failed agent node
    // shows no red highlight and the user can't tell which node broke.
    //
    // Bootstrap only when the channel has no state in the store yet so
    // we never clobber live WS state that arrived first.
    if (jobId) {
      const wfStore = useWorkflowStore.getState();
      const existing = store.getState().byChannel.get(channelId);
      if (!existing || existing.size === 0) {
        (async () => {
          try {
            await wfStore.fetchRuns(jobId);
            const jobRuns = Array.from(useWorkflowStore.getState().runs.values())
              .filter(r => r.jobId === jobId)
              .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
            const latest = jobRuns[0];
            if (!latest) return;
            await wfStore.fetchSteps(latest.id);
            const latestSteps = useWorkflowStore.getState().steps.get(latest.id) ?? [];
            const setNodeState = store.getState().setNodeState;
            for (const step of latestSteps) {
              setNodeState(channelId, step.nodeId, stepStatusToRuntimeState(step.status));
            }
          } catch (err) {
            console.warn('[useWorkflowCanvasState] REST bootstrap failed', err);
          }
        })();
      }
    }

    // One AbortController per effect run — aborts any in-flight REST
    // backfill on cleanup so we don't dirty the next channel's state or
    // re-subscribe an already-unmounted channel (which would leak a
    // server-side SubscriberRecord).
    const controller = new AbortController();

    // Subscribe with the current high-water marks (empty on first mount).
    api.subscribeWorkflowState(channelId, store.getState().getLastSeen(channelId));

    const offEvent = api.onWorkflowStateEvent(msg => {
      if (msg.channelId !== channelId) return;
      store.getState().applyServerFrame(msg);
      if (msg.event && msg.event.type === 'workflow.edge.traversed') {
        recordEdgeTraversal(msg.event.edgeId);
      }
    });

    const offReplayDone = api.onWorkflowStateReplayDone(_msg => {
      // No-op for state purposes — the store has already absorbed the
      // events. A future M-track may flip a `live` flag here for UI.
    });

    const offLagged = api.onWorkflowStateLagged(async ({ channelId: ch, runId }) => {
      if (ch !== channelId) return;
      try {
        // REST-backfill the gap from the last seen seq forward, then
        // re-subscribe; the WS controller will send another `replay_done`.
        const last = store.getState().getLastSeen(channelId).find(x => x.runId === runId);
        const afterSeq = last?.seq ?? 0;
        const url = buildUrl(`/api/runs/${runId}/events?afterSeq=${afterSeq}&limit=${LAG_REST_PAGE_LIMIT}`);
        const res = await fetch(url, { headers: getHeaders(), signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!res.ok) {
          console.warn('[useWorkflowCanvasState] REST backfill failed', res.status, res.statusText);
          return;
        }
        const body = await res.json() as { events: Array<{ seq: number; payload: any }> };
        if (controller.signal.aborted) return;
        store.getState().replayMissed(channelId, runId, body.events.map(e => ({ seq: e.seq, event: e.payload })));
        // Re-subscribe only on the success path, and only if this effect
        // hasn't been torn down. On REST failure we deliberately leave
        // the channel unsubscribed — the next remount will re-subscribe
        // with clean watermarks rather than thrashing the same gap.
        if (controller.signal.aborted) return;
        api.subscribeWorkflowState(channelId, store.getState().getLastSeen(channelId));
      } catch (err) {
        if (controller.signal.aborted) return;
        console.warn('[useWorkflowCanvasState] REST backfill failed', err);
      }
    });

    return () => {
      controller.abort();
      offEvent();
      offReplayDone();
      offLagged();
      api.unsubscribeWorkflowState(channelId);
      // Per-channel state stays in the store across remounts within the
      // same session so a fast tab toggle doesn't lose the visual state.
      // Caller can clearChannel manually when the channel itself is closed.
    };
  }, [channelId]);
}
