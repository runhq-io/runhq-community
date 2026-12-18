import { describe, it, expect, vi } from 'vitest';
import type { ResumedRoundWork, TodoStatus } from '@runhq/server-protocol';
import {
  resumeTicketPolicy,
  syncTicketToResumedRound,
  isSignificantRoundWork,
  hasRoundEvaporated,
  parseShippedReopenMarker,
  SIGNIFICANT_CHANGE_LINES,
  type ResumeTicket,
  type ResumeTicketDeps,
  type ResumeTrigger,
  type ShippedReopenMarker,
} from './resumedRoundTicketSync.js';

const ANCHOR = 'a'.repeat(40);

const work = (over: Partial<ResumedRoundWork> = {}): ResumedRoundWork => ({
  branch: 'ticket-abc',
  anchorSha: ANCHOR,
  commitsAhead: 0,
  changedFiles: 0,
  changedLines: 0,
  ...over,
});

const marker = (over: Partial<ShippedReopenMarker> = {}): ShippedReopenMarker => ({
  status: 'merged',
  branch: 'ticket-abc',
  anchorSha: ANCHOR,
  at: 1_700_000_000_000,
  ...over,
});

const SHIPPED = ['reviewed', 'merged', 'deployed', 'deployed:env-prod'] as const;

describe('resumeTicketPolicy', () => {
  describe('statuses before/at in_progress never move', () => {
    for (const status of ['pending', 'planned', 'in_progress', 'cancelled'] as const) {
      for (const trigger of ['working', 'completed'] as const) {
        it(`${status} → never (${trigger})`, () => {
          expect(resumeTicketPolicy({ status }, null, trigger)).toBe('never');
        });
      }
    }
  });

  describe('done — awaiting review, not shipped', () => {
    // Regression: ticket e0100032. `runhq ready-for-review` set the ticket
    // done, then the coder CLI's trailing output in the same session unlatched
    // the job back to 'working' seconds later — an unconditional reopen there
    // silently reverted the just-finished ticket, and the follow-up needs_help
    // assessment never restored it, so the open PR vanished from the Home merge
    // queue. Incidental session activity is not iteration; real changes are.
    it('reopens on resume (working) only when the round left a trace', () => {
      expect(resumeTicketPolicy({ status: 'done' }, null, 'working')).toBe('if-changed');
    });
    it('does NOT reopen at turn-end (completed) — the completed→done sync owns that', () => {
      expect(resumeTicketPolicy({ status: 'done' }, null, 'completed')).toBe('never');
    });
  });

  describe('shipped statuses — reopened only by a round that earns it', () => {
    for (const status of SHIPPED) {
      it(`${status} → if-significant (working)`, () => {
        expect(resumeTicketPolicy({ status }, null, 'working')).toBe('if-significant');
      });
      // Turn-end counts here (unlike `done`): a round that starts and finishes
      // between two periodic observations would otherwise never be seen.
      it(`${status} → if-significant (completed)`, () => {
        expect(resumeTicketPolicy({ status }, null, 'completed')).toBe('if-significant');
      });
    }
  });

  describe('an outstanding marker outranks the status rules', () => {
    it('in_progress + marker → if-evaporated (our own write is the thing in question)', () => {
      expect(resumeTicketPolicy({ status: 'in_progress' }, marker(), 'working')).toBe('if-evaporated');
      expect(resumeTicketPolicy({ status: 'in_progress' }, marker(), 'completed')).toBe('if-evaporated');
    });
    // A follow-up PR opening moves the ticket to `done`, merging moves it to
    // `merged`, a person may move it anywhere. All of those outrank us.
    for (const status of ['done', 'merged', 'deployed:env-prod', 'cancelled', 'planned'] as const) {
      it(`${status} + marker → forget (someone else owns the status now)`, () => {
        expect(resumeTicketPolicy({ status }, marker(), 'working')).toBe('forget');
      });
    }
  });
});

describe('isSignificantRoundWork', () => {
  it('a commit past the published tip is enough on its own, however small', () => {
    expect(isSignificantRoundWork(work({ commitsAhead: 1, changedFiles: 1, changedLines: 1 }))).toBe(true);
  });
  it('an uncommitted diff must clear the line bar', () => {
    expect(isSignificantRoundWork(work({ changedFiles: 1, changedLines: SIGNIFICANT_CHANGE_LINES }))).toBe(true);
    expect(isSignificantRoundWork(work({ changedFiles: 1, changedLines: SIGNIFICANT_CHANGE_LINES - 1 }))).toBe(false);
  });
  it('an idle worktree is not work', () => {
    expect(isSignificantRoundWork(work())).toBe(false);
  });
  // A dropped screenshot is a changed file with no countable lines. Un-shipping
  // a ticket over it is exactly the class of false positive this bar exists for.
  it('a binary-only change does not reopen a shipped ticket', () => {
    expect(isSignificantRoundWork(work({ changedFiles: 1, changedLines: 0 }))).toBe(false);
  });
});

describe('hasRoundEvaporated', () => {
  it('true when the tree is clean and the published tip never moved', () => {
    expect(hasRoundEvaporated(marker(), work())).toBe(true);
  });
  it('false while the worktree still holds the round', () => {
    expect(hasRoundEvaporated(marker(), work({ changedFiles: 1, changedLines: 3 }))).toBe(false);
    expect(hasRoundEvaporated(marker(), work({ commitsAhead: 1 }))).toBe(false);
  });
  // The dangerous case: the agent committed AND pushed, so the tree is clean
  // again — but the work is real, it is on the remote, and a follow-up PR is
  // about to claim the ticket. Restoring `merged` there would be a lie.
  it('false once the round was published (the anchor moved)', () => {
    expect(hasRoundEvaporated(marker(), work({ anchorSha: 'b'.repeat(40) }))).toBe(false);
  });
  it('false when the job now sits on a different branch', () => {
    expect(hasRoundEvaporated(marker(), work({ branch: 'ticket-other' }))).toBe(false);
  });
});

describe('parseShippedReopenMarker', () => {
  it('round-trips a written marker', () => {
    expect(parseShippedReopenMarker(JSON.stringify(marker()))).toEqual(marker());
  });
  it('degrades to null on absent/garbage/incomplete values', () => {
    expect(parseShippedReopenMarker(null)).toBeNull();
    expect(parseShippedReopenMarker('')).toBeNull();
    expect(parseShippedReopenMarker('not json')).toBeNull();
    expect(parseShippedReopenMarker('"a string"')).toBeNull();
    expect(parseShippedReopenMarker(JSON.stringify({ status: 'merged' }))).toBeNull();
    expect(parseShippedReopenMarker(JSON.stringify({ ...marker(), anchorSha: '' }))).toBeNull();
  });

  // The restore path WRITES this value onto the ticket, and the cloud API
  // stores `status` verbatim — it has no allowlist to bounce a junk value off.
  // A marker that cannot name a real status is corruption, and the safe
  // reading of corruption is "there is no marker".
  it('rejects a status the lifecycle does not recognise', () => {
    for (const status of ['garbage', 'Merged', 'deployed:', '', 42, null]) {
      expect(parseShippedReopenMarker(JSON.stringify({ ...marker(), status }))).toBeNull();
    }
  });

  it('keeps every status the lifecycle DOES recognise, deploy envs included', () => {
    for (const status of ['reviewed', 'merged', 'deployed', 'deployed:denv_9afc8fcfda8d4651'] as const) {
      expect(parseShippedReopenMarker(JSON.stringify({ ...marker(), status }))?.status).toBe(status);
    }
  });
});

describe('syncTicketToResumedRound', () => {
  const makeDeps = (
    ticket: ResumeTicket | null,
    roundWork: ResumedRoundWork | null,
    stored: ShippedReopenMarker | null = null,
  ): ResumeTicketDeps & {
    getRoundWork: ReturnType<typeof vi.fn>;
    setStatus: ReturnType<typeof vi.fn>;
    setMarker: ReturnType<typeof vi.fn>;
    recordStatusChange: ReturnType<typeof vi.fn>;
    onChanged: ReturnType<typeof vi.fn>;
  } => ({
    getTicket: vi.fn(async () => ticket),
    getMarker: vi.fn(() => stored),
    getRoundWork: vi.fn(async () => roundWork),
    setStatus: vi.fn(async () => {}),
    setMarker: vi.fn(async () => {}),
    recordStatusChange: vi.fn(async () => {}),
    onChanged: vi.fn(async () => {}),
  });

  const run = (
    ticket: ResumeTicket | null,
    roundWork: ResumedRoundWork | null,
    trigger: ResumeTrigger = 'working',
    stored: ShippedReopenMarker | null = null,
  ) => {
    const deps = makeDeps(ticket, roundWork, stored);
    return { deps, result: syncTicketToResumedRound(trigger, deps) };
  };

  // The reported behaviour this module exists for: a merged job resumed with a
  // new task, visibly rewriting files, under a header that still reads "Merged".
  it('reopens a MERGED ticket whose resumed round is doing real work', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'merged', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work({ changedFiles: 3, changedLines: 140 }));
    expect(await result).toBe('reopened');
    expect(deps.setStatus).toHaveBeenCalledWith('c1', 'in_progress');
    // The way back is written BEFORE the destructive half, so a crash in
    // between leaves a marker over a still-shipped ticket, which reads as
    // `forget` next time rather than as a lost shipping fact.
    expect(deps.setMarker).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'merged', branch: 'ticket-abc', anchorSha: ANCHOR }),
    );
    expect(deps.setMarker.mock.invocationCallOrder[0]).toBeLessThan(deps.setStatus.mock.invocationCallOrder[0]);
  });

  it('reopens a DEPLOYED ticket and records the exact env-scoped status', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'deployed:denv_9afc8fcfda8d4651', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work({ commitsAhead: 1, changedFiles: 1, changedLines: 2 }));
    expect(await result).toBe('reopened');
    expect(deps.setMarker).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'deployed:denv_9afc8fcfda8d4651' }),
    );
  });

  // Regression: tickets whose code was already deployed were demoted because their worktrees held a change, and nothing could put them
  // back. A change that small is not a round of work.
  it('leaves a shipped ticket alone for an incidental change below the bar', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'deployed:env-prod', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work({ changedFiles: 1, changedLines: 2 }));
    expect(await result).toBe('none');
    expect(deps.setStatus).not.toHaveBeenCalled();
    expect(deps.setMarker).not.toHaveBeenCalled();
  });

  it('reopens a shipped ticket at turn-end too — a short round is still a round', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'merged', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work({ changedFiles: 4, changedLines: 500 }), 'completed');
    expect(await result).toBe('reopened');
    expect(deps.setStatus).toHaveBeenCalledWith('c1', 'in_progress');
  });

  it('restores the shipped status when the round evaporated', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'in_progress', canonicalTaskId: 'c1' };
    const stored = marker({ status: 'deployed:denv_9afc8fcfda8d4651' });
    const { deps, result } = run(ticket, work(), 'completed', stored);
    expect(await result).toBe('restored');
    expect(deps.setStatus).toHaveBeenCalledWith('c1', 'deployed:denv_9afc8fcfda8d4651');
    expect(deps.setMarker).toHaveBeenCalledWith(null);
    // Status first on the way back up: an interrupted restore leaves the ticket
    // shipped with a stale marker, which the next run simply forgets.
    expect(deps.setStatus.mock.invocationCallOrder[0]).toBeLessThan(deps.setMarker.mock.invocationCallOrder[0]);
    expect(deps.onChanged).toHaveBeenCalledWith('t1');
  });

  it('holds the reopened status while the round is still in the worktree', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'in_progress', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work({ changedFiles: 2, changedLines: 60 }), 'working', marker());
    expect(await result).toBe('none');
    expect(deps.setStatus).not.toHaveBeenCalled();
    expect(deps.setMarker).not.toHaveBeenCalled();
  });

  it('does NOT restore once the round was pushed — the PR lifecycle owns it now', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'in_progress', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work({ anchorSha: 'b'.repeat(40) }), 'working', marker());
    expect(await result).toBe('none');
    expect(deps.setStatus).not.toHaveBeenCalled();
  });

  it('forgets the marker once another owner has moved the ticket, without a git read', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'done', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work(), 'working', marker());
    expect(await result).toBe('forgot');
    expect(deps.setMarker).toHaveBeenCalledWith(null);
    expect(deps.setStatus).not.toHaveBeenCalled();
    expect(deps.getRoundWork).not.toHaveBeenCalled();
  });

  it('reopens a DONE ticket on any real change, with no marker (nothing to restore)', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'done', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work({ changedFiles: 1, changedLines: 1 }));
    expect(await result).toBe('reopened');
    expect(deps.setStatus).toHaveBeenCalledWith('c1', 'in_progress');
    expect(deps.setMarker).not.toHaveBeenCalled();
  });

  it('does NOT reopen a DONE ticket on trailing session output with a clean worktree', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'done', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work());
    expect(await result).toBe('none');
    expect(deps.setStatus).not.toHaveBeenCalled();
  });

  it('does nothing for an in_progress ticket with no marker, and never reads the worktree', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'in_progress', canonicalTaskId: 'c1' };
    const { deps, result } = run(ticket, work({ changedLines: 900 }));
    expect(await result).toBe('none');
    expect(deps.getRoundWork).not.toHaveBeenCalled();
  });

  // A job with no worktree (non-git, or a terminal-only session) cannot answer
  // the question, and an unreadable worktree is not evidence in either direction.
  it('does nothing when the worktree cannot be measured', async () => {
    for (const status of ['merged', 'done'] as const) {
      const { deps, result } = run({ id: 't1', status, canonicalTaskId: 'c1' }, null);
      expect(await result).toBe('none');
      expect(deps.setStatus).not.toHaveBeenCalled();
    }
  });

  it('does not restore when the worktree cannot be measured', async () => {
    const { deps, result } = run({ id: 't1', status: 'in_progress', canonicalTaskId: 'c1' }, null, 'working', marker());
    expect(await result).toBe('none');
    expect(deps.setStatus).not.toHaveBeenCalled();
    expect(deps.setMarker).not.toHaveBeenCalled();
  });

  it('skips a ticket with no canonical task link', async () => {
    const ticket: ResumeTicket = { id: 't1', status: 'deployed' as TodoStatus, canonicalTaskId: null };
    const { deps, result } = run(ticket, work({ changedLines: 900 }));
    expect(await result).toBe('none');
    expect(deps.setStatus).not.toHaveBeenCalled();
  });

  // The marker lives on ONE job row. Delete the job mid-round and it goes with
  // it; the activity entry is what still says where the ticket came from.
  describe('the demotion is also written to the ticket\'s own activity log', () => {
    it('records from → to when a shipped ticket is reopened', async () => {
      const ticket: ResumeTicket = { id: 't1', status: 'deployed:denv_9afc8fcfda8d4651', canonicalTaskId: 'c1' };
      const { deps, result } = run(ticket, work({ changedFiles: 2, changedLines: 90 }));
      expect(await result).toBe('reopened');
      expect(deps.recordStatusChange).toHaveBeenCalledWith('c1', 'deployed:denv_9afc8fcfda8d4651', 'in_progress');
    });

    it('records the move back when the round evaporates', async () => {
      const ticket: ResumeTicket = { id: 't1', status: 'in_progress', canonicalTaskId: 'c1' };
      const { deps, result } = run(ticket, work(), 'completed', marker({ status: 'merged' }));
      expect(await result).toBe('restored');
      expect(deps.recordStatusChange).toHaveBeenCalledWith('c1', 'in_progress', 'merged');
    });

    // A `done` ticket's reopen destroys nothing — the completed→done sync
    // re-derives it — so logging it would only add noise.
    it('stays quiet for a DONE ticket reopening', async () => {
      const ticket: ResumeTicket = { id: 't1', status: 'done', canonicalTaskId: 'c1' };
      const { deps, result } = run(ticket, work({ changedFiles: 1, changedLines: 1 }));
      expect(await result).toBe('reopened');
      expect(deps.recordStatusChange).not.toHaveBeenCalled();
    });

    // The entry explains a change that already happened; letting its failure
    // propagate would abort clearing the marker and leave a half-applied move.
    it('a failing log never undoes the status change it describes', async () => {
      const ticket: ResumeTicket = { id: 't1', status: 'in_progress', canonicalTaskId: 'c1' };
      const deps = makeDeps(ticket, work(), marker({ status: 'merged' }));
      deps.recordStatusChange.mockRejectedValue(new Error('cloud down'));

      await expect(syncTicketToResumedRound('completed', deps)).resolves.toBe('restored');
      expect(deps.setStatus).toHaveBeenCalledWith('c1', 'merged');
      expect(deps.setMarker).toHaveBeenCalledWith(null);
      expect(deps.onChanged).toHaveBeenCalledWith('t1');
    });
  });

  it('skips when the ticket is gone', async () => {
    const { deps, result } = run(null, work({ changedLines: 900 }));
    expect(await result).toBe('none');
    expect(deps.setStatus).not.toHaveBeenCalled();
  });
});
