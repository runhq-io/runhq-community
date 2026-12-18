/**
 * useDeployTicketFiling — what the Deploy surface's "fix this" buttons (the
 * test-failure panel's and the deploy-failure log's) do.
 *
 * A button whose run already has a ticket opens it. Otherwise it starts a JOB
 * about the failure the same way every job is started: the platform's own New
 * job surface (the dialog on the web, the sheet on a phone) opens pre-filled
 * with the brief and the task title — `onStartJob`. The person picks the agent
 * and options there and presses Start; that surface files the task, starts its
 * job, and reports the task back through the seed's `onTaskFiled`, which links
 * it to the run.
 *
 * This used to file the task itself and then open the task viewer to assign
 * it — a second, older way to start a job that the New job dialog had long
 * replaced everywhere else. Filing through the New job surface also inherits
 * its one-at-a-time Start (busy while it runs, a failed start reattaching to
 * the task it already filed), which is what kept a slow workspace from
 * collecting duplicate tickets when this hook filed on click.
 *
 * This lives in `@runhq/ui` next to {@link useDeployPanel} for the same reason
 * that one does: the web Deploy tab and the native Deploy pane show the same
 * panel with the same buttons, so the rules are written once and consumed
 * twice. What "open a ticket" and "start a job" mean per platform are the
 * callbacks.
 *
 * The ticket is filed by PROJECT — the workspace picks the project's ticket
 * list (`projectTicketList` on the server) — so these buttons never wait on
 * this client knowing that list.
 *
 * A filed ticket is remembered ON THE RUN (`DeployRecord.filedTickets`, written
 * by the workspace server), not in this panel: coming back to a failed run —
 * later, after a reload, from the phone — shows the ticket already filed for it
 * rather than offering to start another job. Deleting the ticket clears the link
 * server-side (`DeployService.forgetTicket`), so its button comes back; an
 * archived or closed ticket is still the run's ticket.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildDeployAuditFixDescription,
  buildDeployFixLoopBrief,
  deployAuditFixTitle,
  DEPLOY_FIX_LOOP_NOT_READY,
  deployFixLoopReadiness,
  deployAuditTicketKind,
  fixFailureTitle,
  deployFailureTitle,
  type DeployAuditRun,
  type DeployRecord,
  type DeployTicketKind,
} from '@runhq/server-protocol';
import { serverBridge } from '../api/bridge';
import { useProjectStore } from '../stores/projectStore';
import type { NewJobSeed } from '../stores/jobStore';
import {
  buildDeployFailureDescription,
  buildFixFailureDescription,
  buildImproveTestOutputDescription,
} from './deployFormat';

export type { DeployTicketKind };

type FiledTickets = Partial<Record<DeployTicketKind, string>>;

export interface UseDeployTicketFilingOptions {
  projectId: string;
  /** The run on screen, whose already-filed tickets the panel shows instead of re-offering them. */
  record: DeployRecord | null;
  /** Open a ticket already filed for the run. */
  onOpenTicket: (todoId: string) => void;
  /** Open the platform's New job surface for this project, pre-filled with `seed`. */
  onStartJob: (seed: NewJobSeed) => void;
}

export interface DeployTicketFiling {
  /**
   * The tickets already filed for {@link UseDeployTicketFilingOptions.record},
   * by button. A button with a ticket here opens it instead of starting a job.
   */
  filedTickets: FiledTickets;
  /** Start a job to fix the tests that failed (or were stopped) in this run. */
  startFixJob: (rec: DeployRecord) => void;
  /** Start a job to make this project's test output short while passing and specific when failing. */
  startImproveOutputJob: (rec: DeployRecord) => void;
  /** Start a job to fix a run whose deploy command failed (see `isDeployCommandFailure`). */
  startDeployFixJob: (rec: DeployRecord) => void;
  /** Start a job to fix one audit's findings on this run (its ticket: `filedTickets[deployAuditTicketKind(auditId)]`). */
  startAuditFixJob: (rec: DeployRecord, audit: DeployAuditRun) => void;
}

export function useDeployTicketFiling({
  projectId,
  record,
  onOpenTicket,
  onStartJob,
}: UseDeployTicketFilingOptions): DeployTicketFiling {
  // Tickets filed from this panel, by run id — shown straight away, before the
  // server's `deploy:update` echo carries them on the record (and kept if that
  // link write fails, so the ticket just filed is never re-offered here). An
  // entry is dropped once the record confirms it: from then on the record is
  // the only source, so a link the server later clears is not masked.
  const [filedHere, setFiledHere] = useState<Record<string, FiledTickets>>({});

  const recordId = record?.id ?? null;
  const confirmed = record?.filedTickets;
  useEffect(() => {
    if (!recordId || !confirmed) return;
    setFiledHere((prev) => {
      const local = prev[recordId];
      if (!local) return prev;
      const pending = Object.fromEntries(
        Object.entries(local).filter(([k, id]) => confirmed[k as DeployTicketKind] !== id),
      ) as FiledTickets;
      if (Object.keys(pending).length === Object.keys(local).length) return prev;
      const next = { ...prev };
      if (Object.keys(pending).length) next[recordId] = pending;
      else delete next[recordId];
      return next;
    });
  }, [recordId, confirmed]);

  const filedTickets: FiledTickets = record ? { ...filedHere[record.id], ...record.filedTickets } : {};
  const filedTicketsRef = useRef(filedTickets);
  filedTicketsRef.current = filedTickets;

  const start = useCallback(
    (kind: DeployTicketKind, rec: DeployRecord, brief: { title: string; description: string }) => {
      // Already filed for this run (another device may have done it since the
      // button rendered): open that one rather than starting a duplicate.
      const existing = rec.id === record?.id ? filedTicketsRef.current[kind] : undefined;
      if (existing) {
        onOpenTicket(existing);
        return;
      }
      const project = useProjectStore.getState().projects.get(projectId);
      const readiness = project ? deployFixLoopReadiness(project, rec.environmentId) : null;
      onStartJob({
        ...brief,
        // A job about improving test output ships like any other: the box is for fixing the deploy.
        ...(kind === 'improve' ? {} : {
          deployLoop: {
            environmentName: rec.environmentName,
            unavailable: readiness?.state === 'ready' ? null : DEPLOY_FIX_LOOP_NOT_READY[readiness?.state ?? 'environment_missing'],
            brief: buildDeployFixLoopBrief(rec.environmentName),
            arm: async (todoId: string) => {
              // Never resolve without the server having it: the job would start
              // with nobody listening for its deploys.
              const api = serverBridge()?.deploy;
              if (!api) throw new Error('Not connected to server');
              useProjectStore.getState().applyProject(await api.armFixLoop(projectId, rec.environmentId, todoId));
            },
          },
        }),
        // Remember the task on the run it was filed FROM — shown here at once,
        // and written to the run so every later visit, on any device, sees it
        // too. Neither depends on this panel still being mounted when the New
        // job surface files the task. The ticket exists either way, so a
        // failed link write is logged rather than reported.
        onTaskFiled: (todoId) => {
          setFiledHere((prev) => ({ ...prev, [rec.id]: { ...prev[rec.id], [kind]: todoId } }));
          void serverBridge()?.deploy?.linkTicket(projectId, rec.id, kind, todoId).catch((err: unknown) => {
            console.warn(`[DeployTicketFiling] could not link ticket ${todoId} to deploy ${rec.id}:`, err);
          });
        },
      });
    },
    [projectId, onOpenTicket, onStartJob, record?.id],
  );

  const startFixJob = useCallback(
    (rec: DeployRecord) => {
      start('fix', rec, {
        title: fixFailureTitle(rec),
        description: buildFixFailureDescription(rec),
      });
    },
    [start],
  );

  const startImproveOutputJob = useCallback(
    (rec: DeployRecord) => {
      start('improve', rec, {
        title: `Improve test output for ${rec.environmentName} deploys`,
        description: buildImproveTestOutputDescription(rec),
      });
    },
    [start],
  );

  const startDeployFixJob = useCallback(
    (rec: DeployRecord) => {
      start('deploy', rec, {
        title: deployFailureTitle(rec),
        description: buildDeployFailureDescription(rec),
      });
    },
    [start],
  );

  const startAuditFixJob = useCallback(
    (rec: DeployRecord, audit: DeployAuditRun) => {
      start(deployAuditTicketKind(audit.auditId), rec, {
        title: deployAuditFixTitle(rec, audit),
        description: buildDeployAuditFixDescription(rec, audit),
      });
    },
    [start],
  );

  return {
    filedTickets,
    startFixJob,
    startImproveOutputJob,
    startDeployFixJob,
    startAuditFixJob,
  };
}
