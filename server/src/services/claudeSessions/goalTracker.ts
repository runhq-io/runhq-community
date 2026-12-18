/**
 * Follows a chat process's `/goal` while one runs, and forwards each change.
 *
 * The CLI keeps a goal's state in the conversation's transcript, as
 * `goal_status` attachments (see @runhq/server-protocol claudeGoal). It does
 * not put them on stream-json stdout — 2.1.337 neither forwards the SDK's
 * `active_goal` event nor sends the attachment — and the not-yet-met checks
 * happen inside one turn, between which stdout carries only the model's own
 * continuation. So the transcript is the one place a chat learns that a goal
 * was checked, met, judged impossible or cleared.
 *
 * Reading it costs nothing while no goal runs: the tail is opened when the
 * CLI says a goal exists — its `/goal` command printed something, or the
 * conversation's history (seeded from the same transcript) left one running
 * — and closed when the goal ends or the process does. Only lines naming a
 * `goal_status` are parsed; the rest of what the CLI appends (request blobs
 * of hundreds of KB) is skipped as text.
 */

import * as fs from 'node:fs';
import {
  CLAUDE_GOAL_STATUS_EVENT,
  claudeGoalStatusRecord,
  foldClaudeGoalStatus,
  isClaudeGoalCommandOutput,
  type ClaudeGoal,
} from '@runhq/server-protocol';
import { JsonlTailer, type TranscriptTailerOptions } from './TranscriptTailer.js';
import { goalStatusEvent, parseTranscriptLines, type ClaudeStreamEvent, type TranscriptRecord } from './transcriptRecords.js';

const GOAL_STATUS_MARK = '"goal_status"';

/** Transcript lines → only the `goal_status` records among them. */
export function parseGoalStatusLines(text: string): TranscriptRecord[] {
  if (!text.includes(GOAL_STATUS_MARK)) return [];
  const lines = text.split('\n').filter((line) => line.includes(GOAL_STATUS_MARK));
  return parseTranscriptLines(lines.join('\n')).filter((record) => record.type === 'attachment');
}

/** The goal a run of stream events leaves (the server's own `runhq:goal_status` events). */
export function goalAfterEvents(events: readonly ClaudeStreamEvent[], from: ClaudeGoal | null = null): ClaudeGoal | null {
  let goal = from;
  for (const event of events) {
    if (event.type !== CLAUDE_GOAL_STATUS_EVENT) continue;
    const record = claudeGoalStatusRecord(event.goal);
    if (record) goal = foldClaudeGoalStatus(goal, record, typeof event.at === 'number' ? event.at : null);
  }
  return goal;
}

export interface ClaudeGoalTrackerOptions {
  /** The conversation's transcript, or null while the CLI has not created it. */
  locate: () => string | null;
  /** A `runhq:goal_status` event for the session's viewers. */
  emit: (event: ClaudeStreamEvent) => void;
  /** Tailer options (tests shorten the poll). */
  tailer?: Omit<TranscriptTailerOptions, 'startOffset'>;
}

export class ClaudeGoalTracker {
  private goal: ClaudeGoal | null = null;
  /** Where this process's own records begin; earlier ones came in as history. */
  private startOffset = 0;
  private tailer: JsonlTailer<TranscriptRecord> | null = null;
  private file: string | null = null;
  private stopped = false;

  constructor(private readonly options: ClaudeGoalTrackerOptions) {}

  /** The goal as last reported. */
  get current(): ClaudeGoal | null {
    return this.goal;
  }

  /**
   * At spawn, before the CLI writes anything: remember where the transcript
   * ends, and follow at once when the history left a goal running (the CLI
   * restores it on resume and goes on checking it).
   */
  begin(seed: readonly ClaudeStreamEvent[] | undefined): void {
    const file = this.options.locate();
    this.startOffset = file ? sizeOf(file) : 0;
    this.goal = goalAfterEvents(seed ?? []);
    if (this.goal?.state === 'active') this.follow();
  }

  /** Every stream event the process emits: its `/goal` output means a goal may have just changed. */
  observe(event: ClaudeStreamEvent): void {
    if (isClaudeGoalCommandOutput(event)) this.follow();
  }

  stop(): void {
    this.stopped = true;
    this.closeTailer();
  }

  private follow(): void {
    if (this.stopped) return;
    if (this.tailer) {
      void this.tailer.read();
      return;
    }
    const file = this.file ?? this.options.locate();
    if (!file) return;
    this.file = file;
    const tailer = new JsonlTailer<TranscriptRecord>(file, parseGoalStatusLines, { ...this.options.tailer, startOffset: this.startOffset });
    tailer.on('records', (records: TranscriptRecord[]) => this.onRecords(records));
    tailer.on('error', (err: Error) => console.warn(`[ClaudeCode] goal tail of ${file} failed: ${err.message}`));
    this.tailer = tailer;
    tailer.start();
  }

  private onRecords(records: TranscriptRecord[]): void {
    for (const record of records) {
      const event = goalStatusEvent(record);
      if (!event) continue;
      this.goal = goalAfterEvents([event], this.goal);
      this.options.emit(event);
    }
    // Ended: nothing more to follow until the next `/goal`. Whatever was
    // read stays read — the next tail starts where this one stopped.
    if (this.goal?.state !== 'active') this.closeTailer();
  }

  private closeTailer(): void {
    if (!this.tailer) return;
    this.startOffset = this.tailer.completePosition;
    this.tailer.stop();
    this.tailer.removeAllListeners();
    this.tailer = null;
  }
}

function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}
