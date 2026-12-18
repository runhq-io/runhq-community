/**
 * Which deploys are running right now, per project — for the surfaces that
 * mark a live run OUTSIDE the Deploy tab (the tool strip's spinner beside
 * "Deploy"), where `useDeployPanel`'s own history is not mounted.
 *
 * Two feeds, the same two the Deploy tab reconciles: a history read (the
 * whole truth for one project at the moment it was answered) and the live
 * `deploy:update` events (one record each). The history read is the one that
 * can go stale in flight — a run that finishes between the request and the
 * response would come back `running` — so a record seen finishing live is
 * remembered, and no later read can put it back.
 *
 * Deploy history and its events are gated on `manage_project` server-side, so
 * a viewer without it reads nothing here and no surface marks a run.
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import type { DeployRecord } from '@runhq/server-protocol';
import { serverBridge } from '../api/bridge';

interface RunningDeploysState {
  /** Project id → its running records, newest first. A project with none is absent. */
  byProject: ReadonlyMap<string, readonly DeployRecord[]>;
  /** Record ids observed finishing live — a stale history read cannot revive them. */
  finished: ReadonlySet<string>;
  /** A full history read for one project: replaces that project's running set. */
  reconcile: (projectId: string, history: readonly DeployRecord[]) => void;
  /** One live `deploy:update`. */
  apply: (record: DeployRecord) => void;
}

const isLive = (r: DeployRecord): boolean => r.outcome === 'running';
const newestFirst = (a: DeployRecord, b: DeployRecord): number => b.startedAt - a.startedAt;

function withProject(
  byProject: ReadonlyMap<string, readonly DeployRecord[]>,
  projectId: string,
  running: readonly DeployRecord[],
): ReadonlyMap<string, readonly DeployRecord[]> {
  const next = new Map(byProject);
  if (running.length > 0) next.set(projectId, [...running].sort(newestFirst));
  else next.delete(projectId);
  return next;
}

export const useRunningDeploysStore = create<RunningDeploysState>((set) => ({
  byProject: new Map(),
  finished: new Set(),
  reconcile: (projectId, history) =>
    set((s) => {
      const running = history.filter((r) => isLive(r) && !s.finished.has(r.id));
      const prev = s.byProject.get(projectId) ?? [];
      // Same ids in the same phases: keep identity, so subscribers do not re-render.
      const key = (list: readonly DeployRecord[]) => list.map((r) => `${r.id}:${r.phase ?? ''}:${r.waitingForInput ? 'input' : ''}`).sort().join(',');
      if (key(prev) === key(running)) return s;
      return { byProject: withProject(s.byProject, projectId, running) };
    }),
  apply: (record) =>
    set((s) => {
      const others = (s.byProject.get(record.projectId) ?? []).filter((r) => r.id !== record.id);
      if (isLive(record)) {
        return { byProject: withProject(s.byProject, record.projectId, [...others, record]) };
      }
      const finished = new Set(s.finished).add(record.id);
      return { finished, byProject: withProject(s.byProject, record.projectId, others) };
    }),
}));

const NONE: readonly DeployRecord[] = [];

/**
 * The project's running deploys, newest first (empty when none) — read from
 * the server on mount, on a project switch and on every reconnect (events
 * missed while disconnected are not replayed), and kept current by the live
 * updates in between.
 */
export function useRunningDeploys(projectId: string | null | undefined): readonly DeployRecord[] {
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    const load = () => {
      void serverBridge()?.deploy?.history(projectId).then((history) => {
        if (!cancelled) useRunningDeploysStore.getState().reconcile(projectId, history ?? []);
      }).catch(() => { /* unreachable server: keep what the live feed last said */ });
    };
    load();
    const bridge = serverBridge();
    const unsubConnected = bridge?.connection?.onConnected?.(load);
    const unsubUpdate = bridge?.deploy?.onUpdate(({ record }) => useRunningDeploysStore.getState().apply(record));
    return () => {
      cancelled = true;
      unsubConnected?.();
      unsubUpdate?.();
    };
  }, [projectId]);
  return useRunningDeploysStore((s) => (projectId ? s.byProject.get(projectId) : undefined) ?? NONE);
}

/**
 * What a tool row says about something of its own in flight — a deploy. Run
 * state, not a count: the row marks it (a spinner, or the waiting mark when a
 * run has stopped on a question in its terminal) and names it in the tooltip.
 */
export interface ToolRunState {
  /** "Running tests · production", "Waiting for input · production", or a count. */
  title: string;
  /** A run is parked on a question only a person can answer (`DeployRecord.waitingForInput`). */
  waitingForInput: boolean;
}

/** How a tool row marks and names the project's running deploys; null when none run. */
export function runningDeploysStatus(running: readonly DeployRecord[]): ToolRunState | null {
  if (running.length === 0) return null;
  const waiting = running.filter((r) => r.waitingForInput);
  if (running.length > 1) {
    return {
      title: `${running.length} deploys running${waiting.length > 0 ? ` · ${waiting.length} waiting for input` : ''}`,
      waitingForInput: waiting.length > 0,
    };
  }
  const [run] = running;
  if (run.waitingForInput) return { title: `Waiting for input · ${run.environmentName}`, waitingForInput: true };
  const doing = run.phase === 'testing' ? 'Running tests' : run.phase === 'auditing' ? 'Auditing' : 'Deploying';
  return { title: `${doing} · ${run.environmentName}`, waitingForInput: false };
}
