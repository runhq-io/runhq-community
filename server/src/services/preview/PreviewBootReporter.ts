/**
 * PreviewBootReporter — records and tracks boot diagnostics for preview pipelines.
 *
 * Maintains in-flight and finished reports, one per project, replacing failures
 * with successes when available. Reports capture stage progression, timing,
 * errors, and output tails for diagnostic and UX purposes.
 */
import type { BootStage, PreviewBootReport, StageRecord } from '@runhq/server-protocol';

export interface BootHandle {
  /**
   * Marks the current running stage as 'pass', transitions to the new stage
   * with status 'running', and records its timestamp.
   */
  stage(stage: BootStage): void;

  /**
   * Records a skipped stage without changing the current running state.
   * The skipped stage remains at the provided timestamp.
   */
  skip(stage: BootStage): void;

  /**
   * Marks the current running stage as 'fail' with error and optional output tail,
   * and marks the report finished with ok:false.
   */
  fail(error: string, outputTail?: string | null): void;

  /**
   * Marks the current running stage as 'pass' and marks the report finished
   * with ok:true.
   */
  succeed(): void;
}

interface Report {
  generation: number;
  report: PreviewBootReport;
  currentRunningIndex: number | null;
}

export class PreviewBootReporter {
  private readonly now: () => number;
  private readonly reports = new Map<string, Report>();
  private readonly generations = new Map<string, number>();

  constructor(now?: () => number) {
    this.now = now ?? (() => Date.now());
  }

  /**
   * Begin a new boot report for a project. Returns a BootHandle for controlling
   * the boot pipeline. Only the latest report per project is kept in memory.
   * Each handle is bound to a specific generation — superseded handles become no-ops.
   */
  begin(projectId: string, kind: 'baseline' | 'pr'): BootHandle {
    const startedAt = this.now();
    const generation = (this.generations.get(projectId) ?? 0) + 1;
    this.generations.set(projectId, generation);

    const report: PreviewBootReport = {
      projectId,
      kind,
      startedAt,
      finishedAt: null,
      ok: null,
      stages: [],
    };

    const reportWrapper: Report = {
      generation,
      report,
      currentRunningIndex: null,
    };

    this.reports.set(projectId, reportWrapper);

    return this.createHandle(projectId, generation);
  }

  /**
   * Get the most recent report for a project (by startedAt), or null if none exists.
   */
  latest(projectId: string): PreviewBootReport | null {
    const wrapper = this.reports.get(projectId);
    return wrapper ? wrapper.report : null;
  }

  private createHandle(projectId: string, generation: number): BootHandle {
    return {
      stage: (stage: BootStage) => {
        this.transitionStage(projectId, generation, stage);
      },
      skip: (stage: BootStage) => {
        this.skipStage(projectId, generation, stage);
      },
      fail: (error: string, outputTail?: string | null) => {
        this.failCurrent(projectId, generation, error, outputTail ?? null);
      },
      succeed: () => {
        this.succeedCurrent(projectId, generation);
      },
    };
  }

  private transitionStage(projectId: string, generation: number, stage: BootStage): void {
    const wrapper = this.reports.get(projectId);
    // No-op if: report doesn't exist, is superseded, or is already finished
    if (!wrapper || wrapper.generation !== generation || wrapper.report.finishedAt !== null) return;

    const { report, currentRunningIndex } = wrapper;

    // Mark the current running stage as 'pass'
    if (currentRunningIndex !== null && currentRunningIndex >= 0 && currentRunningIndex < report.stages.length) {
      const current = report.stages[currentRunningIndex];
      if (current.status === 'running') {
        current.status = 'pass';
      }
    }

    // Add the new stage as 'running'
    const newStage: StageRecord = {
      stage,
      status: 'running',
      at: this.now(),
    };
    report.stages.push(newStage);
    wrapper.currentRunningIndex = report.stages.length - 1;
  }

  private skipStage(projectId: string, generation: number, stage: BootStage): void {
    const wrapper = this.reports.get(projectId);
    // No-op if: report doesn't exist, is superseded, or is already finished
    if (!wrapper || wrapper.generation !== generation || wrapper.report.finishedAt !== null) return;

    const { report } = wrapper;

    // Add the skipped stage (does not change currentRunningIndex)
    const skippedStage: StageRecord = {
      stage,
      status: 'skipped',
      at: this.now(),
    };
    report.stages.push(skippedStage);
  }

  private failCurrent(projectId: string, generation: number, error: string, outputTail: string | null): void {
    const wrapper = this.reports.get(projectId);
    // No-op if: report doesn't exist, is superseded, or is already finished
    if (!wrapper || wrapper.generation !== generation || wrapper.report.finishedAt !== null) return;

    const { report, currentRunningIndex } = wrapper;

    // Mark the current running stage as 'fail' with error and outputTail
    if (currentRunningIndex !== null && currentRunningIndex >= 0 && currentRunningIndex < report.stages.length) {
      const current = report.stages[currentRunningIndex];
      if (current.status === 'running') {
        current.status = 'fail';
        current.error = error;
        current.outputTail = outputTail;
      }
    }

    // Mark the report as finished with ok:false
    report.finishedAt = this.now();
    report.ok = false;
  }

  private succeedCurrent(projectId: string, generation: number): void {
    const wrapper = this.reports.get(projectId);
    // No-op if: report doesn't exist, is superseded, or is already finished
    if (!wrapper || wrapper.generation !== generation || wrapper.report.finishedAt !== null) return;

    const { report, currentRunningIndex } = wrapper;

    // Mark the current running stage as 'pass'
    if (currentRunningIndex !== null && currentRunningIndex >= 0 && currentRunningIndex < report.stages.length) {
      const current = report.stages[currentRunningIndex];
      if (current.status === 'running') {
        current.status = 'pass';
      }
    }

    // Mark the report as finished with ok:true
    report.finishedAt = this.now();
    report.ok = true;
  }
}
