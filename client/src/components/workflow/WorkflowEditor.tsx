import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useState, useRef } from 'react';
import { applyNodeChanges, applyEdgeChanges, addEdge, reconnectEdge, type NodeChange, type EdgeChange, type Connection, type Node, type Edge } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { WorkflowDefinition, WorkflowNode, WorkflowEdge } from '@runhq/server-protocol';
import { DEFAULT_AGENT_NODE_POSITION } from '@runhq/server-protocol';
import { Save, Download, Upload, Plus, X, LayoutGrid, Play, Loader2, AlertTriangle, Check } from 'lucide-react';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../users/crmControls';
import { FlowCanvas } from './FlowCanvas';
import { NodePalette } from './NodePalette';
import { NodeInspector } from './NodeInspector';
import { ToolEventsPanel } from './ToolEventsPanel';
import { OverflowMenu, type OverflowMenuItem } from './OverflowMenu';
import { validateDefinition } from './validation';
import { pickRunTrigger, runDisabledReason as runDisabledReasonFor } from './runGate';
import { runControlLabel, runControlTitle } from '@/stores/workflowRunControlStore';
import { autoLayout, hasUnpositionedNodes, type LayoutNodeInput, type LayoutEdgeInput } from './autoLayout';

const AUTOSAVE_DEBOUNCE_MS = 500;

/**
 * Stringify nodes/edges using only the fields the server persists, so dirty
 * tracking ignores xyflow's runtime-injected fields (`measured`, `width`,
 * `height`, `selected`, `dragging`, …). These get added to node/edge objects
 * via `applyNodeChanges` — e.g. xyflow measures dimensions on mount — and
 * would otherwise make the freshly-loaded graph diverge from its own seeded
 * baseline and paint dirty=true with no user edits.
 *
 * Mirrors the persistable shape declared by `workflowNodeSchema` /
 * `workflowEdgeSchema` in @runhq/server-protocol.
 */
export function canonicalDefKey(nodes: Node[], edges: Edge[]): string {
  const cNodes = nodes.map(n => {
    const nx = n as Node & {
      addedBy?: 'human' | 'agent';
      addedInRunId?: string;
    };
    return {
      id: n.id,
      type: n.type,
      position: n.position,
      data: n.data,
      ...(nx.addedBy !== undefined ? { addedBy: nx.addedBy } : {}),
      ...(nx.addedInRunId !== undefined ? { addedInRunId: nx.addedInRunId } : {}),
    };
  });
  const cEdges = edges.map(e => {
    const ex = e as Edge & { addedBy?: 'human' | 'agent'; addedInRunId?: string };
    return {
      id: e.id,
      source: e.source,
      target: e.target,
      data: e.data,
      ...(ex.addedBy !== undefined ? { addedBy: ex.addedBy } : {}),
      ...(ex.addedInRunId !== undefined ? { addedInRunId: ex.addedInRunId } : {}),
    };
  });
  return JSON.stringify({ nodes: cNodes, edges: cEdges });
}

/**
 * Run dagre auto-layout iff the incoming graph has any node parked at the
 * server's default sentinel position — the unambiguous signal that the
 * agent just added unpositioned nodes via `modify_workflow`. Idempotent
 * after the first pass (laid-out positions are pixel-unique floats, never
 * the sentinel integer pair).
 */
function maybeLayout<N extends LayoutNodeInput>(
  nodes: N[],
  edges: LayoutEdgeInput[],
): N[] {
  return hasUnpositionedNodes(nodes, DEFAULT_AGENT_NODE_POSITION)
    ? autoLayout(nodes, edges)
    : nodes;
}

export interface WorkflowEditorHandle {
  /** Append a node to the canvas. */
  addNode: (node: WorkflowNode) => void;
  /**
   * Focus a node from outside the canvas: select it (opens the inspector),
   * center the viewport on it, and spotlight the given dot-paths in the
   * active inspector.
   */
  focusNode: (nodeId: string, fieldPaths?: string[]) => void;
  /** Trigger an explicit save with the current in-memory definition. */
  triggerSave: () => Promise<void>;
  /** Whether the in-memory definition diverges from the last-saved one. */
  isDirty: () => boolean;
  /** Whether the editor is currently saving. */
  isSaving: () => boolean;
  /** Live validation error string (empty when valid). */
  getValidationError: () => string | null;
}

export interface WorkflowEditorProps {
  definition: WorkflowDefinition;
  readOnly?: boolean;
  autoSave?: boolean;
  onSave?: (def: WorkflowDefinition) => Promise<void>;
  onExport?: () => void;
  onImport?: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  activeRunId?: string | null;
  agentId?: string;
  /**
   * Parent project/agent home folder — passed through to inspectors that
   * surface a folder picker (e.g. Terminal node cwd) so the picker can
   * default to and "Home"-button back to a meaningful starting location.
   */
  homePath?: string;
  /**
   * The project this workflow belongs to, when known. Threaded to
   * `NodeInspector` so secret-consuming nodes can surface the project's Secret
   * Variables editor. Callers without a project context (e.g. server-wide agent
   * graph templates) omit it.
   */
  projectId?: string;
  /** Hide the left node-palette sidebar (the consumer surfaces node creation differently). */
  hidePalette?: boolean;
  /** When true, the right inspector panel is rendered only when a node is selected. */
  inspectorWhenSelectedOnly?: boolean;
  /** When provided, the floating toolbar renders a "+ New node" button that
   *  calls this handler. The handler is expected to surface a node picker
   *  (e.g. NodePaletteModal) and feed the chosen node back via the imperative
   *  `addNode` handle. */
  onAddNodeRequest?: () => void;
  /**
   * Fires when a node is "activated" (double-clicked) on the canvas. Distinct
   * from selection — selection still opens the inspector. Job UI uses this to
   * switch the surrounding tool-tab to whatever surface the node represents
   * (e.g. terminal node → latest terminal instance). Passed through to
   * `FlowCanvas.onNodeActivate`.
   */
  onNodeActivate?: (node: WorkflowNode) => void;
  /**
   * When provided, a trigger node's properties panel renders a "Run" button
   * that fires that specific trigger on demand (the manual entry point — same
   * as a chat "run it now"). The handler receives the trigger node's id and
   * owns confirmation + navigation to the run view; the editor only forwards
   * the control and reflects in-flight state via `running`. Omitted for
   * surfaces that aren't job-bound (e.g. agent graph templates, read-only views).
   */
  onRunTrigger?: (triggerNodeId: string) => void;
  /** True while a run kicked off by `onRunTrigger` is being created — disables
   *  the inspector's Run button and shows a spinner so it can't double-fire. */
  running?: boolean;
  /** True when a run is already in flight for this workflow (any status
   *  running/queued) — disables Run so a second concurrent run can't start. */
  runInProgress?: boolean;
  /**
   * True when a Run press resumes the conversation the job's coder already
   * holds (the server's own start-or-resume answer — see
   * workflowRunControlStore). The toolbar button then reads "Resume", the same
   * word the job's tool tab bar shows for the same press.
   */
  runResumes?: boolean;
  /**
   * Reports which trigger the toolbar's Run button would fire and why it is
   * currently disabled, so hosts can render an equivalent Run control outside
   * the canvas (the job's tool tab bar does). Only the editor knows the live
   * canvas state — the trigger precedence, validation errors, and whether an
   * autosave is still in flight — so it is the one publishing this rather than
   * each host re-deriving it from the persisted definition. Must be stable
   * (memoized) — the editor calls it whenever the gate changes.
   */
  onRunGateChange?: (gate: { triggerNodeId?: string; disabledReason?: string }) => void;
}

export const WorkflowEditor = forwardRef<WorkflowEditorHandle, WorkflowEditorProps>(function WorkflowEditor(
  { definition, readOnly, autoSave, onSave, onExport, onImport, onDirtyChange, activeRunId, agentId, homePath, projectId, hidePalette, inspectorWhenSelectedOnly, onAddNodeRequest, onNodeActivate, onRunTrigger, running, runInProgress, runResumes, onRunGateChange },
  ref,
) {
  const [nodes, setNodes] = useState<Node[]>(
    () => maybeLayout(definition.nodes as LayoutNodeInput[], definition.edges) as Node[],
  );
  // Lift provenance from the WorkflowEdge top-level field into the React Flow
  // edge's `data` sub-object. Provenance is no longer visualized on the canvas
  // (the graph reads by node type + live spotlight only), but the
  // `addedBy` field is preserved in `data` for the inspector and the
  // revert-to-human edit logic; React Flow only forwards `data` to components.
  const [edges, setEdges] = useState<Edge[]>(
    definition.edges.map(e => ({
      ...e,
      data: { ...e.data, addedBy: e.addedBy },
    })) as Edge[],
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  // Dot-paths to spotlight in the active inspector, set by `focusNode` (the
  // credential-request flow). Cleared whenever the selection changes by any
  // other means so the ring doesn't linger on an unrelated node.
  const [highlightFields, setHighlightFields] = useState<string[] | undefined>(undefined);
  // Bumped by `focusNode` to ask the canvas to recenter on the focused node.
  // A monotonically-increasing token (not just the id) so re-focusing the
  // same node still triggers a recenter.
  const [centerRequest, setCenterRequest] = useState<{ nodeId: string; token: number } | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  // Dirty tracking compares the *local* def (what the user is editing) against
  // the last-saved snapshot, not the incoming prop. Comparing against the prop
  // would (a) leave dirty=false during local edits — the orange-dot indicator
  // would never appear — and (b) flash dirty=true between Save and the
  // post-save prop sync because `setLastSavedDefKey(propKey)` captures the
  // pre-save prop in closure.
  //
  // The key is canonicalized to only the schema-persistable fields. xyflow
  // injects `measured`, `width`, `height`, `selected`, `dragging`, etc. into
  // nodes/edges via applyNodeChanges (e.g. when it measures node dimensions on
  // mount). Including those in the key would make the freshly-mounted graph
  // diverge from its own seeded baseline and paint dirty=true even though the
  // user hasn't touched anything.
  //
  // `propKey` exists only to fire the external-sync effect below when the
  // parent re-injects a new definition (e.g. workflow.graph.mutated, tab
  // switch, autosave from another client).
  const propKey = useMemo(() => JSON.stringify(definition), [definition]);
  const defKey = useMemo(() => canonicalDefKey(nodes, edges), [nodes, edges]);
  // Baseline is keyed from the PROP's pre-layout definition. When maybeLayout
  // ran during initialisation, `nodes` (and therefore `defKey`) already has
  // new pixel positions, so seeding from `defKey` would make dirty=false and
  // suppress the autosave that should persist the laid-out result. Seeding
  // from the raw prop guarantees dirty=true when layout ran and dirty=false
  // when it didn't (positions unchanged → same canonical string).
  const [lastSavedDefKey, setLastSavedDefKey] = useState<string>(() => {
    const initEdges = definition.edges.map(e => ({
      ...e,
      data: { ...e.data, addedBy: e.addedBy },
    })) as Edge[];
    return canonicalDefKey(definition.nodes as Node[], initEdges);
  });
  const dirty = defKey !== lastSavedDefKey;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    const liftedEdges = definition.edges.map(e => ({
      ...e,
      data: { ...e.data, addedBy: e.addedBy },
    })) as Edge[];
    // Detect sentinel positions on the INCOMING definition (not the lifted
    // edges — `liftedEdges` only differs in `data`, not in source/target).
    const startNodes = maybeLayout(
      definition.nodes as LayoutNodeInput[],
      definition.edges,
    ) as Node[];
    setNodes(startNodes);
    // Re-lift provenance when the definition reloads externally (e.g. after
    // the consumer fetches a fresh definition following workflow.graph.mutated).
    setEdges(liftedEdges);
    // Baseline is the PROP's pre-layout state. When we laid out, local nodes
    // (= startNodes) differ from this baseline → dirty=true → autosave
    // persists. When we didn't lay out, startNodes === definition.nodes →
    // dirty=false → no spurious save.
    setLastSavedDefKey(canonicalDefKey(definition.nodes as Node[], liftedEdges));
  }, [propKey]);    // intentionally on the stringified def, not the unstable reference

  const onNodesChange = useCallback((changes: NodeChange[]) => setNodes(ns => applyNodeChanges(changes, ns)), []);
  const onEdgesChange = useCallback((changes: EdgeChange[]) => setEdges(es => applyEdgeChanges(changes, es)), []);
  const onConnect = useCallback((c: Connection) => {
    setEdges(es => addEdge({ ...c, id: `e_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }, es));
  }, []);
  // shouldReplaceId: false preserves the original edge id on reconnect.
  // The default would regenerate it from source+target, breaking selection
  // state and clashing with our `e_<timestamp>_<rand>` id scheme.
  const onReconnect = useCallback((oldEdge: Edge, newConnection: Connection) => {
    setEdges(es => reconnectEdge(oldEdge, newConnection, es, { shouldReplaceId: false }));
  }, []);
  const addNode = useCallback((node: WorkflowNode) => setNodes(ns => [...ns, node as unknown as Node]), []);

  /**
   * When a human edits a node that was added by an agent, transfer ownership
   * to `'human'` and drop `addedInRunId`. This keeps provenance accurate: the
   * node content now reflects a human decision, not the original agent output.
   */
  const handleNodeChange = useCallback((updated: WorkflowNode) => {
    const existing = nodes.find(n => n.id === updated.id) as WorkflowNode | undefined;
    let next = updated;
    if (existing?.addedBy === 'agent') {
      const { addedInRunId: _dropped, ...rest } = next as WorkflowNode & { addedInRunId?: string };
      next = { ...rest, addedBy: 'human' } as WorkflowNode;
    }
    setNodes(ns => ns.map(n => n.id === next.id ? (next as unknown as Node) : n));
  }, [nodes]);

  const def: WorkflowDefinition = useMemo(
    () => ({ nodes: nodes as unknown as WorkflowNode[], edges: edges as any }),
    [nodes, edges],
  );

  // Validate live
  useEffect(() => {
    const r = validateDefinition(def);
    setValidationError(r.ok ? null : r.error);
  }, [def]);

  // Auto-save with debounce
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!autoSave || !onSave || readOnly) return;
    // No diff vs the last saved baseline — a propKey reload that doesn't
    // change anything (or a non-position-affecting re-render) shouldn't
    // round-trip to the server. The auto-layout pass relies on this:
    // when the editor mounts with sentinel nodes, `nodes` are laid out
    // before first render so dirty=true → the save fires; when nodes
    // arrive already positioned, dirty=false → no save.
    if (defKey === lastSavedDefKey) return;
    if (validationError) return;     // never save invalid state
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      setSaving(true);
      try {
        await onSave(def);
        setSavedAt(Date.now());
        setLastSavedDefKey(defKey);
      } catch (err) {
        console.error('autosave failed', err);
      } finally {
        setSaving(false);
      }
    }, AUTOSAVE_DEBOUNCE_MS);
    return () => { if (saveTimer.current) clearTimeout(saveTimer.current); };
  }, [def, autoSave, onSave, readOnly, validationError]);

  const explicitSave = useCallback(async () => {
    if (!onSave || validationError) return;
    setSaving(true);
    try { await onSave(def); setSavedAt(Date.now()); setLastSavedDefKey(defKey); }
    finally { setSaving(false); }
  }, [onSave, validationError, def, defKey]);

  // Inspector-driven selection: dispatch a select NodeChange through the same
  // `onNodesChange` xyflow uses for canvas clicks. Forcing `selected` directly
  // on `decoratedNodes` (the previous approach) overrode xyflow's controlled
  // state and silently swallowed every canvas click.
  //
  // We also call `setSelectedNodeId` directly. Inspector visibility is no longer
  // bridged off xyflow's `onSelectionChange` (that fired on mousedown and popped
  // the inspector open mid-drag — see FlowCanvas), so a programmatic "jump to
  // node" gesture from inside the inspector must update both layers itself.
  const selectNodeOnCanvas = useCallback((id: string) => {
    const changes: NodeChange[] = [];
    for (const n of nodes) {
      const shouldBeSelected = n.id === id;
      if (!!n.selected !== shouldBeSelected) {
        changes.push({ type: 'select', id: n.id, selected: shouldBeSelected });
      }
    }
    if (changes.length > 0) onNodesChange(changes);
    setSelectedNodeId(id);
    setHighlightFields(undefined);
  }, [nodes, onNodesChange]);

  const clearSelection = useCallback(() => {
    const changes: NodeChange[] = nodes
      .filter(n => n.selected)
      .map(n => ({ type: 'select', id: n.id, selected: false }));
    if (changes.length > 0) onNodesChange(changes);
    setSelectedNodeId(null);
    setHighlightFields(undefined);
  }, [nodes, onNodesChange]);

  // Programmatic focus from outside the canvas (chat field-spotlight button).
  // Reuses the same select-on-canvas gesture a node click performs (so the
  // inspector opens identically), then layers the spotlight + recenter.
  const focusNode = useCallback((nodeId: string, fieldPaths?: string[]) => {
    const changes: NodeChange[] = [];
    for (const n of nodes) {
      const shouldBeSelected = n.id === nodeId;
      if (!!n.selected !== shouldBeSelected) {
        changes.push({ type: 'select', id: n.id, selected: shouldBeSelected });
      }
    }
    if (changes.length > 0) onNodesChange(changes);
    setSelectedNodeId(nodeId);
    setHighlightFields(fieldPaths && fieldPaths.length > 0 ? fieldPaths : undefined);
    setCenterRequest(prev => ({ nodeId, token: (prev?.token ?? 0) + 1 }));
  }, [nodes, onNodesChange]);

  // Imperative API for consumers that render their own toolbar.
  useImperativeHandle(ref, () => ({
    addNode,
    focusNode,
    triggerSave: explicitSave,
    isDirty: () => dirty,
    isSaving: () => saving,
    getValidationError: () => validationError,
  }), [addNode, focusNode, explicitSave, dirty, saving, validationError]);

  const decoratedNodes = useMemo(
    () => nodes.map(n => {
      // Lift WorkflowNode top-level provenance into the React Flow node's
      // `data` sub-object. Node renderers no longer visualize provenance, but
      // `addedBy`/`addedInRunId` are preserved in `data` for the inspector and
      // the revert-to-human edit logic; React Flow forwards only `data` to
      // node-component props. Mirror of the edge-side lift in `setEdges` above.
      const nx = n as Node & { addedBy?: 'human' | 'agent'; addedInRunId?: string };
      return {
        ...n,
        data: {
          ...(n.data as object),
          ...(nx.addedBy !== undefined ? { addedBy: nx.addedBy } : {}),
          ...(nx.addedInRunId !== undefined ? { addedInRunId: nx.addedInRunId } : {}),
        },
      };
    }),
    [nodes],
  );

  const selectedNode = nodes.find(n => n.id === selectedNodeId) as WorkflowNode | undefined;
  const showInspector = !inspectorWhenSelectedOnly || !!selectedNode;

  // Overflow menu items for the built-in toolbar. Save / Export / Import all
  // live here so the visible chrome stays minimal — only "+ New node" remains
  // as a primary call-to-action.
  const overflowItems: OverflowMenuItem[] = [];
  if (!autoSave && onSave) {
    overflowItems.push({
      id: 'save',
      label: 'Save',
      icon: <Save className="w-3.5 h-3.5" />,
      hint: '⌘S',
      disabled: readOnly || !!validationError || saving,
      onClick: () => { void explicitSave(); },
    });
  }
  if (onExport) {
    overflowItems.push({
      id: 'export',
      label: 'Export',
      icon: <Download className="w-3.5 h-3.5" />,
      onClick: onExport,
    });
  }
  if (onImport && !readOnly) {
    overflowItems.push({
      id: 'import',
      label: 'Import',
      icon: <Upload className="w-3.5 h-3.5" />,
      onClick: async () => { try { await onImport(); } catch (err) { console.error('import failed', err); } },
    });
  }
  if (!readOnly) {
    overflowItems.push({
      id: 'rearrange',
      label: 'Rearrange',
      icon: <LayoutGrid className="w-3.5 h-3.5" />,
      onClick: () => setNodes(ns =>
        autoLayout(
          ns as unknown as LayoutNodeInput[],
          edges as unknown as LayoutEdgeInput[],
        ) as Node[],
      ),
    });
  }

  const showAddNode = !!onAddNodeRequest && !readOnly;
  const showMenu = overflowItems.length > 0;
  // The floating toolbar's chips: the secondary-button look, raised off the canvas.
  const menuChipClass = `pointer-events-auto ${SECONDARY_BUTTON} shadow-sm`;
  const statusPillClass =
    'pointer-events-auto inline-flex h-8 max-w-md items-center gap-1.5 truncate rounded-lg border border-slate-700 bg-slate-800 px-3 text-xs shadow-sm';
  // The toolbar Run button (and the trigger inspector's) fires this trigger,
  // and is blocked for the reason below — the same rule the job view applies
  // to the stored graph while this editor is not mounted (see runGate.ts).
  const runTriggerId = useMemo(() => pickRunTrigger(def.nodes), [def]);
  const runDisabledReason = runDisabledReasonFor({ runInProgress, validationError, saving });
  const runDisabled = !!runDisabledReason;
  const showRunButton = !!onRunTrigger && !readOnly && !!runTriggerId;
  const run = { resumes: runResumes };

  // Mirror the toolbar Run button's own gate out to the host. A read-only
  // canvas reports no trigger at all, so hosts hide their Run control rather
  // than render one that can never fire.
  const gateTriggerId = readOnly ? undefined : runTriggerId;
  useEffect(() => {
    onRunGateChange?.({ triggerNodeId: gateTriggerId, disabledReason: runDisabledReason });
  }, [onRunGateChange, gateTriggerId, runDisabledReason]);

  return (
    <div className="flex h-full flex-col bg-slate-900">
      <div className="flex flex-1 min-h-0">
        {!hidePalette && (
          <NodePalette readOnly={readOnly} onAddNode={addNode} />
        )}
        <div className="flex-1 min-w-0 relative">
          <FlowCanvas
            nodes={decoratedNodes} edges={edges} readOnly={readOnly}
            onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect} onReconnect={onReconnect}
            onSelect={(id) => { setSelectedNodeId(id); setHighlightFields(undefined); }}
            onNodeActivate={onNodeActivate ? (node) => onNodeActivate(node as unknown as WorkflowNode) : undefined}
            onAddNode={addNode}
            centerRequest={centerRequest}
          />
          {(showRunButton || showMenu || showAddNode || !readOnly) && (
            <div className="absolute top-3 left-3 z-10 flex items-center gap-2 pointer-events-none">
              {showRunButton && (
                <button
                  type="button"
                  onClick={() => { if (runTriggerId) onRunTrigger!(runTriggerId); }}
                  disabled={!!running || runDisabled}
                  title={runDisabledReason ?? runControlTitle(run)}
                  aria-label={`${runControlLabel(run)} workflow`}
                  className={`pointer-events-auto ${PRIMARY_BUTTON} shadow-sm`}
                >
                  {(running || runInProgress)
                    ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    : <Play className="w-3.5 h-3.5" />}
                  <span>{(running || runInProgress) ? 'Running…' : runControlLabel(run)}</span>
                </button>
              )}
              {showMenu && (
                <OverflowMenu
                  items={overflowItems}
                  ariaLabel="Workflow actions"
                  triggerLabel="Menu"
                  align="left"
                  showIndicator={dirty}
                  buttonClassName={menuChipClass}
                />
              )}
              {showAddNode && (
                <button
                  type="button"
                  onClick={onAddNodeRequest}
                  className={menuChipClass}
                  aria-label="Add node"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>New node</span>
                </button>
              )}
              {(saving || (!saving && savedAt) || validationError) && (
                <span
                  className={`${statusPillClass} ${
                    validationError ? 'text-rose-300' : 'text-slate-400'
                  }`}
                  title={validationError ?? undefined}
                >
                  {validationError
                    ? <><AlertTriangle className="h-3.5 w-3.5 shrink-0" />{validationError}</>
                    : saving ? 'Saving…' : <><Check className="h-3.5 w-3.5 shrink-0 text-emerald-300" />Saved</>}
                </span>
              )}
            </div>
          )}
        </div>
        {showInspector && (
          <div className="relative flex w-96 shrink-0 flex-col overflow-y-auto border-l border-slate-700/70 bg-slate-900">
            {selectedNode && (
              <div className="absolute right-3 top-3 z-10">
                <button
                  type="button"
                  onClick={clearSelection}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
                  aria-label="Close inspector"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}
            <NodeInspector
              node={selectedNode ?? null}
              edges={edges as unknown as WorkflowEdge[]}
              nodes={nodes as unknown as WorkflowNode[]}
              readOnly={readOnly}
              agentId={agentId}
              homePath={homePath}
              projectId={projectId}
              onChange={handleNodeChange}
              onEdgesChange={(updated) => setEdges(updated as unknown as Edge[])}
              onSelectNode={selectNodeOnCanvas}
              highlightFields={highlightFields}
              onRunTrigger={onRunTrigger}
              running={running}
              runDisabled={runDisabled}
              runDisabledReason={runDisabledReason}
            />
            <ToolEventsPanel
              runId={activeRunId ?? null}
              nodeId={selectedNode?.id ?? null}
            />
          </div>
        )}
      </div>
    </div>
  );
});
