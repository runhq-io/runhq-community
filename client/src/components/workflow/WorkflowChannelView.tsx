import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { filenameFromContentDisposition, type JobWorkflow, type WorkflowNode } from '@runhq/server-protocol';
import { useWorkflowStore } from '@/stores/workflowStore';
import { useWorkflowStateStore } from '@/stores/useWorkflowStateStore';
import { useWorkflowRunControlStore } from '@/stores/workflowRunControlStore';
import { useJobStore } from '@runhq/ui';
import { useProjectStore } from '@runhq/ui';
import { RunDrawer } from './RunDrawer';
import { WorkflowEditor, type WorkflowEditorHandle } from './WorkflowEditor';
import { NodePaletteModal } from './NodePaletteModal';
import { CanvasRuntimeProvider } from './CanvasRuntimeContext';
import { useWorkflowCanvasState } from '../../hooks/useWorkflowCanvasState';
import { storedRunGate, type CanvasRunGate } from './runGate';

// Workspace-scoped URL/header helpers — see workflowStore.ts for rationale.
const buildUrl = (path: string): string =>
  (window as any).server?.connection?.buildUrl?.(path) ?? path;
const getHeaders = (contentType?: string): HeadersInit =>
  (window as any).server?.connection?.getHeaders?.(contentType) ?? {};

export interface WorkflowChannelViewProps {
  jobId: string;
  /**
   * Forwarded to `WorkflowEditor` — fires on node double-click. The job UI
   * shell uses this to switch the surrounding tool tab to the surface a node
   * represents (terminal/chat/files), while leaving single-click
   * selection wired to the canvas inspector.
   */
  onNodeActivate?: (node: WorkflowNode) => void;
  /**
   * Whether the graph is on screen. The view is kept mounted for every open
   * job — it owns the job's Run/Resume gate and the run call behind it — but
   * the canvas (the xyflow editor, its live-state subscription, the run
   * drawer) is built only once the graph is first shown, then kept so its
   * state survives toggling. Until then the gate comes from the stored
   * workflow. Defaults to shown.
   *
   * One job per mount: hosts key the view by `jobId`, so nothing built for
   * one job (its canvas, its run state) carries over to the next.
   */
  shown?: boolean;
}

export function WorkflowChannelView({ jobId, onNodeActivate, shown = true }: WorkflowChannelViewProps) {
  const wf = useWorkflowStore(s => s.jobWorkflows.get(jobId));
  const fetchJobWorkflow = useWorkflowStore(s => s.fetchJobWorkflow);
  const runJobWorkflow = useWorkflowStore(s => s.runJobWorkflow);
  const fetchRuns = useWorkflowStore(s => s.fetchRuns);
  const fetchCoderDisposition = useWorkflowStore(s => s.fetchCoderDisposition);
  // Would a Run press resume the job's coder? The server's answer, undefined
  // until it arrives and for a graph that launches no coder.
  const runResumes = useWorkflowStore(s => s.coderDispositions.get(jobId)?.resumes);
  // A run is "in progress" when any run for this job is running/queued. Kept
  // live by the store's workflow.run.started/finished WS handlers, so the Run
  // button re-enables automatically once the active run finishes.
  const runInProgress = useWorkflowStore(s =>
    Array.from(s.runs.values()).some(
      r => r.jobId === jobId && (r.status === 'running' || r.status === 'queued'),
    ),
  );

  // The job's status is one of the moments the coder disposition can change.
  const job = useJobStore(s => s.jobs.get(jobId));

  const definitionStale = useWorkflowStateStore(s => s.definitionStale);
  const clearDefinitionStale = useWorkflowStateStore(s => s.clearDefinitionStale);

  // The trigger node the user pressed Run on. Held in a shared store rather
  // than local state so Run controls outside the canvas (the tool tab bar)
  // route through this same code path — this view owns the run call and the run
  // drawer that opens on success.
  const requestedTriggerNodeId = useWorkflowRunControlStore(s => s.requestedTrigger.get(jobId) ?? null);
  const clearRequest = useWorkflowRunControlStore(s => s.clearRequest);
  const publishGate = useWorkflowRunControlStore(s => s.publishGate);

  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  // The run the last press started. Accepting the press is only half of it:
  // the run then fails or succeeds on its own (a coder that cannot be resumed
  // fails a step after the request has long returned), and a failure there is
  // the press's failure — the person who pressed Resume must be told, wherever
  // they pressed it. Kept apart from activeRunId, which follows the drawer.
  const [pressedRunId, setPressedRunId] = useState<string | null>(null);
  const pressedRun = useWorkflowStore(s => (pressedRunId ? s.runs.get(pressedRunId) : undefined));
  const pressedRunFailure = pressedRun?.status === 'failed'
    ? (pressedRun.error?.message ?? 'The run failed')
    : null;
  useEffect(() => {
    if (pressedRunFailure) setRunError(pressedRunFailure);
  }, [pressedRunFailure]);
  // The canvas is built once the graph is first shown, then kept.
  const [canvasBuilt, setCanvasBuilt] = useState(shown);
  if (shown && !canvasBuilt) setCanvasBuilt(true);

  // The canvas half of the Run gate (trigger precedence + validation +
  // save-in-flight). The mounted editor reports it from the live canvas,
  // which may hold an unsaved edit or a save in flight. Without a canvas the
  // same rule is applied to the stored definition, which the store keeps
  // current (jobWorkflow:updated) whether or not it is shown.
  const [editorGate, setEditorGate] = useState<CanvasRunGate | null>(null);
  const definition = wf?.definition;
  const storedGate = useMemo<CanvasRunGate>(
    () => (definition ? storedRunGate(definition, runInProgress) : {}),
    [definition, runInProgress],
  );
  const canvasGate = editorGate ?? storedGate;

  // Publish the canvas gate, folded together with the run state this view
  // owns, for any host rendering its own Run control. Retracted on unmount so
  // hosts stop offering Run once the job is gone.
  useEffect(() => {
    publishGate(jobId, {
      triggerNodeId: canvasGate.triggerNodeId,
      disabledReason: canvasGate.disabledReason,
      busy: running || runInProgress,
      resumes: runResumes,
      error: runError ?? undefined,
    });
  }, [publishGate, jobId, canvasGate.triggerNodeId, canvasGate.disabledReason, running, runInProgress, runResumes, runError]);
  // Retract the gate and drop any undispatched Run when this job's graph goes
  // away, so a request can't fire against a job the user has navigated off.
  useEffect(() => () => {
    publishGate(jobId, null);
    clearRequest(jobId);
  }, [publishGate, clearRequest, jobId]);

  // Fire the workflow as soon as a Run is requested. On success the new run
  // becomes the active run, so the RunDrawer + tool panel below switch to it —
  // the "open the run view" half of the button's contract.
  //
  // The ref guards against a second dispatch of the same request: React remounts
  // effects under StrictMode, and a workflow run has real side effects, so
  // firing twice is not merely wasteful. Cleared in `finally`, which also clears
  // the request — the next Run press writes a fresh one.
  const dispatching = useRef(false);
  useEffect(() => {
    if (!requestedTriggerNodeId || dispatching.current) return;
    dispatching.current = true;
    setRunning(true);
    // A fresh Run supersedes the previous attempt's error, whichever surface
    // raised it.
    setRunError(null);
    setPressedRunId(null);
    void (async () => {
      try {
        const runId = await runJobWorkflow(jobId, requestedTriggerNodeId);
        setActiveRunId(runId);
        setPressedRunId(runId);
      } catch (err) {
        setRunError(err instanceof Error ? err.message : 'Run failed');
      } finally {
        clearRequest(jobId);
        setRunning(false);
        dispatching.current = false;
      }
    })();
  }, [requestedTriggerNodeId, jobId, runJobWorkflow, clearRequest]);

  useEffect(() => { fetchJobWorkflow(jobId); }, [jobId, fetchJobWorkflow]);
  // Seed the runs list so the Run button's in-progress guard is accurate on
  // first render (WS events keep it current thereafter).
  useEffect(() => { fetchRuns(jobId); }, [jobId, fetchRuns]);
  // Ask what a Run press would do with the coder — start or resume — and ask
  // again at every point the answer can change: the graph was edited (a coder
  // node came or went), a run finished (the coder it launched now holds the
  // conversation — the launch is fire-and-forget, so the run ends before the
  // coder has written anything), and the job's status moved (the coder went
  // to work or came back, by which time its transcript certainly exists).
  // The answer is the server's own start-or-resume decision, so "Resume" is
  // never shown for a press that would start the ticket over.
  const graphVersion = wf?.updatedAt;
  const jobStatus = job?.status;
  useEffect(() => {
    if (runInProgress) return;
    fetchCoderDisposition(jobId);
  }, [jobId, fetchCoderDisposition, graphVersion, runInProgress, jobStatus]);

  // When the server signals that the live job-fork definition was mutated by
  // the agent (workflow.graph.mutated event → store sets definitionStale=true),
  // refetch the definition so the canvas reflects the agent's changes without
  // requiring a manual reload.
  useEffect(() => {
    if (definitionStale) {
      void fetchJobWorkflow(jobId).then(() => clearDefinitionStale());
    }
  }, [definitionStale, jobId, fetchJobWorkflow, clearDefinitionStale]);

  if (!canvasBuilt) return null;
  if (!wf) {
    return <div className="p-6 text-slate-400 text-sm">Loading graph…</div>;
  }
  return (
    <JobWorkflowCanvas
      jobId={jobId}
      workflow={wf}
      onNodeActivate={onNodeActivate}
      onRunGateChange={setEditorGate}
      activeRunId={activeRunId}
      onSelectRun={setActiveRunId}
      running={running}
      runInProgress={runInProgress}
      runResumes={runResumes}
      runError={runError}
    />
  );
}

interface JobWorkflowCanvasProps {
  jobId: string;
  workflow: JobWorkflow;
  onNodeActivate?: (node: WorkflowNode) => void;
  onRunGateChange: (gate: CanvasRunGate) => void;
  activeRunId: string | null;
  onSelectRun: (runId: string | null) => void;
  running: boolean;
  runInProgress: boolean;
  runResumes: boolean | undefined;
  runError: string | null;
}

/**
 * The graph on screen: the editor, its live node-state subscription, the run
 * drawer and the node palette. Built by WorkflowChannelView only once the
 * graph has been shown; the run state it draws is owned by that view.
 */
function JobWorkflowCanvas({
  jobId, workflow: wf, onNodeActivate, onRunGateChange, activeRunId, onSelectRun, running, runInProgress, runResumes, runError,
}: JobWorkflowCanvasProps) {
  const fetchJobWorkflow = useWorkflowStore(s => s.fetchJobWorkflow);
  const saveJobWorkflow = useWorkflowStore(s => s.saveJobWorkflow);
  const requestRunTrigger = useWorkflowRunControlStore(s => s.requestRunTrigger);
  // The job carries the canonical channelId (the chat surface this
  // workflow renders into). Falls back to undefined → null for the
  // runtime context, which short-circuits subscription.
  const job = useJobStore(s => s.jobs.get(jobId));
  const channelId = job?.channelId ?? null;
  const project = useProjectStore(s => job?.projectId ? s.projects.get(job.projectId) : undefined);
  const homePath = project?.startingFolder ?? undefined;
  useWorkflowCanvasState(channelId, jobId);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const editorRef = useRef<WorkflowEditorHandle>(null);

  const handleExport = useCallback(async () => {
    // window.open() can't attach the Authorization header, so the server
    // rejects the navigation with "Token required". Fetch with auth and
    // trigger a client-side download via Blob, honoring the
    // content-disposition filename the server returns.
    const res = await fetch(buildUrl(`/api/jobs/${jobId}/workflow/export`), {
      headers: getHeaders(),
    });
    if (!res.ok) {
      console.error('export failed', res.status, await res.text());
      return;
    }
    const blob = await res.blob();
    const filename =
      filenameFromContentDisposition(res.headers.get('content-disposition')) ?? `job-${jobId}-workflow.json`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, [jobId]);

  const handleImport = useCallback(async () => {
    return new Promise<void>((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json,application/json';
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) { resolve(); return; }
        try {
          const text = await file.text();
          const res = await fetch(buildUrl(`/api/jobs/${jobId}/workflow/import`), {
            method: 'POST',
            headers: getHeaders('application/json'),
            body: text,
          });
          if (!res.ok) {
            reject(new Error('Import failed: ' + await res.text()));
            return;
          }
          await fetchJobWorkflow(jobId);
          resolve();
        } catch (err) {
          reject(err);
        }
      };
      input.click();
    });
  }, [jobId, fetchJobWorkflow]);

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 min-h-0">
        <CanvasRuntimeProvider channelId={channelId}>
          <WorkflowEditor
            ref={editorRef}
            definition={wf.definition}
            activeRunId={activeRunId}
            agentId={wf.agentId}
            homePath={homePath}
            projectId={job?.projectId ?? undefined}
            // Job workflows are mutated by the agent at runtime; auto-layout
            // detects sentinel positions on first view and lays the graph out,
            // and autoSave is what makes those new positions stick without
            // requiring the user to click Save. Distinct from AgentGraphTab,
            // which is a user-edited template — that flow keeps manual saves.
            autoSave
            onSave={(def) => saveJobWorkflow(jobId, def)}
            onExport={handleExport}
            onImport={handleImport}
            hidePalette
            inspectorWhenSelectedOnly
            onAddNodeRequest={() => setPaletteOpen(true)}
            onNodeActivate={onNodeActivate}
            onRunTrigger={(triggerNodeId) => requestRunTrigger(jobId, triggerNodeId)}
            onRunGateChange={onRunGateChange}
            running={running}
            runInProgress={runInProgress}
            runResumes={runResumes}
          />
        </CanvasRuntimeProvider>
      </div>
      {runError && (
        <div className="border-t border-rose-400/30 bg-rose-400/10 px-4 py-2 text-xs text-rose-300" role="alert">
          Couldn’t run workflow: {runError}
        </div>
      )}
      <RunDrawer
        jobId={jobId}
        activeRunId={activeRunId}
        onSelectRun={onSelectRun}
      />
      <NodePaletteModal
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onAddNode={(node) => editorRef.current?.addNode(node)}
      />
    </div>
  );
}
