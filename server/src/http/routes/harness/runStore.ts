/**
 * Durable persistence for completed /tests harness runs.
 *
 * Live run status is held in-memory in tests-harness.ts (`HARNESS_RUNS`, keyed
 * by runId) only for the duration of a run + polling. THIS module is the
 * durable record: every finished run is written to the `harness_runs` table so
 * the page can show per-case history and regressions over time, surviving
 * server restarts. `actual_node_types` is derived from the final graph at
 * write time so each row is self-contained.
 */
import { and, desc, eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { DrizzleDb } from '../../../db/index.js';
import { harnessRuns, type HarnessRunRow } from '../../../db/schema.js';
import type { HarnessRunResult } from './runCase.js';

export interface HarnessRunSummary {
  id: string;
  caseId: string;
  verdict: string;
  reasoning: string;
  structuralOk: boolean;
  expectedNodeTypes: string[];
  actualNodeTypes: string[];
  questionsAsked: number;
  credentialsFilled: number;
  jobId: string;
  channelId: string;
  startedAt: number;
  finishedAt: number;
}

export interface HarnessRunRecord extends HarnessRunSummary {
  finalGraph: unknown | null;
  transcript: unknown[] | null;
}

function safeJson<T>(s: string | null, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

/** Distinct node `type`s present in a final graph definition. */
function deriveNodeTypes(finalGraph: unknown): string[] {
  const nodes = (finalGraph as { nodes?: { type?: string }[] } | null | undefined)?.nodes ?? [];
  return [...new Set(nodes.map((n) => n?.type).filter((t): t is string => !!t))];
}

export function persistHarnessRun(
  db: DrizzleDb,
  serverId: string,
  result: HarnessRunResult,
  startedAt: number,
  finishedAt: number,
  expectedNodeTypes: string[] = [],
): string {
  const id = ids.msg();
  db.insert(harnessRuns)
    .values({
      id,
      serverId,
      caseId: result.caseId,
      verdict: result.verdict,
      reasoning: result.reasoning ?? '',
      structuralOk: result.structuralOk ? 1 : 0,
      expectedNodeTypes: JSON.stringify(expectedNodeTypes),
      actualNodeTypes: JSON.stringify(deriveNodeTypes(result.finalGraph)),
      questionsAsked: JSON.stringify(result.answeredQuestions ?? []),
      jobId: result.jobId ?? '',
      channelId: result.channelId ?? '',
      finalGraph: result.finalGraph != null ? JSON.stringify(result.finalGraph) : null,
      transcript: result.transcript != null ? JSON.stringify(result.transcript) : null,
      startedAt,
      finishedAt,
    })
    .run();
  return id;
}

function rowToSummary(r: HarnessRunRow): HarnessRunSummary {
  return {
    id: r.id,
    caseId: r.caseId,
    verdict: r.verdict,
    reasoning: r.reasoning,
    structuralOk: r.structuralOk === 1,
    expectedNodeTypes: safeJson<string[]>(r.expectedNodeTypes, []),
    actualNodeTypes: safeJson<string[]>(r.actualNodeTypes, []),
    questionsAsked: safeJson<string[]>(r.questionsAsked, []).length,
    credentialsFilled: r.credentialsFilled,
    jobId: r.jobId,
    channelId: r.channelId,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
  };
}

/** Newest-first, capped at 50 per case (super-admin-only; never user-facing). */
export function listHarnessRuns(db: DrizzleDb, serverId: string, caseId: string): HarnessRunSummary[] {
  return db
    .select()
    .from(harnessRuns)
    .where(and(eq(harnessRuns.serverId, serverId), eq(harnessRuns.caseId, caseId)))
    .orderBy(desc(harnessRuns.finishedAt))
    .limit(50)
    .all()
    .map(rowToSummary);
}

export function getHarnessRun(db: DrizzleDb, id: string): HarnessRunRecord | null {
  const r = db.select().from(harnessRuns).where(eq(harnessRuns.id, id)).get();
  if (!r) return null;
  return {
    ...rowToSummary(r),
    finalGraph: safeJson<unknown | null>(r.finalGraph, null),
    transcript: safeJson<unknown[] | null>(r.transcript, null),
  };
}
