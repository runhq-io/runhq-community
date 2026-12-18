import { describe, it, expect } from 'vitest';
import {
  isDeployedStatus, deployedEnvId, makeDeployedStatus,
  isTerminalStatus, isOpenStatus, isRejectableStatus, isUnfinishedStatus, todoStatusRank, todoStatusLabel,
  isStatusRegression, isTodoStatus, isStagedForDeploy,
} from './index';

const envs = [{ id: 'stg', name: 'staging' }, { id: 'prod', name: 'production' }];

describe('deployed status helpers', () => {
  it('detects deployed statuses incl. legacy bare', () => {
    expect(isDeployedStatus('deployed:stg')).toBe(true);
    expect(isDeployedStatus('deployed')).toBe(true);
    expect(isDeployedStatus('merged')).toBe(false);
  });
  it('extracts env id (null for legacy bare)', () => {
    expect(deployedEnvId('deployed:prod')).toBe('prod');
    expect(deployedEnvId('deployed')).toBeNull();
    expect(deployedEnvId('merged')).toBeNull();
  });
  it('builds env-qualified status', () => {
    expect(makeDeployedStatus('prod')).toBe('deployed:prod');
  });
});

describe('terminal/open', () => {
  it('terminal = cancelled or any deployed', () => {
    expect(isTerminalStatus('cancelled')).toBe(true);
    expect(isTerminalStatus('deployed:stg')).toBe(true);
    expect(isTerminalStatus('deployed')).toBe(true);
    expect(isTerminalStatus('done')).toBe(false);
    expect(isTerminalStatus('merged')).toBe(false);
    expect(isOpenStatus('done')).toBe(true);
    expect(isOpenStatus('deployed:stg')).toBe(false);
  });
});

describe('unfinished', () => {
  it('is the stages before the work is handed over', () => {
    for (const s of ['pending', 'planned', 'in_progress']) {
      expect(isUnfinishedStatus(s)).toBe(true);
    }
  });
  it('is false from `done` on — the work is done, what follows is review/merge/deploy', () => {
    for (const s of ['done', 'reviewed', 'merged', 'deployed', 'deployed:prod']) {
      expect(isUnfinishedStatus(s)).toBe(false);
    }
  });
  it('is false for `cancelled` — abandoned is not unfinished', () => {
    expect(isUnfinishedStatus('cancelled')).toBe(false);
  });
});

describe('rejectable', () => {
  it('in-flight statuses are rejectable', () => {
    for (const s of ['pending', 'planned', 'in_progress', 'reviewed', 'needs_review', 'done']) {
      expect(isRejectableStatus(s)).toBe(true);
    }
  });
  it('shipped / terminal / pre-board statuses are not rejectable', () => {
    expect(isRejectableStatus('merged')).toBe(false);
    expect(isRejectableStatus('deployed')).toBe(false);
    expect(isRejectableStatus('deployed:prod')).toBe(false);
    expect(isRejectableStatus('cancelled')).toBe(false);
    expect(isRejectableStatus('pending_approval')).toBe(false);
  });
});

describe('ranking', () => {
  it('orders base phases then envs by deployConfig order', () => {
    expect(todoStatusRank('pending', envs)).toBe(0);
    expect(todoStatusRank('merged', envs)).toBe(5);
    expect(todoStatusRank('deployed:stg', envs)).toBe(6);
    expect(todoStatusRank('deployed:prod', envs)).toBeGreaterThan(todoStatusRank('deployed:stg', envs));
    expect(todoStatusRank('cancelled', envs)).toBe(-1);
  });
  it('unknown env and legacy bare sort after known envs', () => {
    expect(todoStatusRank('deployed', envs)).toBeGreaterThan(todoStatusRank('deployed:prod', envs));
    expect(todoStatusRank('deployed:ghost', envs)).toBeGreaterThan(todoStatusRank('deployed:prod', envs));
  });
});

describe('label', () => {
  it('renders env name for deployed', () => {
    expect(todoStatusLabel('deployed:prod', envs)).toBe('Deployed → production');
    expect(todoStatusLabel('deployed', envs)).toBe('Deployed');
    expect(todoStatusLabel('reviewed', envs)).toBe('Reviewed');
  });
});

describe('isStatusRegression', () => {
  it('flags a completion status that would un-ship a deployed task', () => {
    // The regression: a member picks "Done" on a task the production
    // deploy already promoted, and the shipping fact is destroyed for good.
    expect(isStatusRegression('deployed:prod', 'done', envs)).toBe(true);
    expect(isStatusRegression('deployed:prod', 'reviewed', envs)).toBe(true);
    expect(isStatusRegression('deployed:prod', 'merged', envs)).toBe(true);
    expect(isStatusRegression('merged', 'done', envs)).toBe(true);
    expect(isStatusRegression('reviewed', 'done', envs)).toBe(true);
  });

  it('flags demoting production to a lower deploy environment', () => {
    expect(isStatusRegression('deployed:prod', 'deployed:stg', envs)).toBe(true);
    expect(isStatusRegression('deployed:stg', 'deployed:prod', envs)).toBe(false);
  });

  it('treats reopening and cancelling a shipped task as ordinary edits', () => {
    for (const target of ['pending', 'planned', 'in_progress', 'cancelled']) {
      expect(isStatusRegression('deployed:prod', target, envs)).toBe(false);
      expect(isStatusRegression('merged', target, envs)).toBe(false);
    }
  });

  it('never flags a forward move, including out of cancelled', () => {
    expect(isStatusRegression('in_progress', 'done', envs)).toBe(false);
    expect(isStatusRegression('done', 'merged', envs)).toBe(false);
    expect(isStatusRegression('merged', 'deployed:stg', envs)).toBe(false);
    expect(isStatusRegression('cancelled', 'done', envs)).toBe(false);
  });

  it('never flags an unchanged status or an unknown current', () => {
    expect(isStatusRegression('deployed:prod', 'deployed:prod', envs)).toBe(false);
    expect(isStatusRegression(null, 'done', envs)).toBe(false);
    expect(isStatusRegression(undefined, 'done', envs)).toBe(false);
  });

  it('without environments still flags a completion status over any deploy status', () => {
    // Callers that cannot resolve deployConfig must still be safe: every deploy
    // status outranks `merged`, so the check holds even unqualified.
    expect(isStatusRegression('deployed:prod', 'done')).toBe(true);
    expect(isStatusRegression('deployed', 'done')).toBe(true);
  });
});

describe('isTodoStatus', () => {
  // Nothing on the write path enforces the union at runtime (the cloud API
  // stores `status` as free text), so a value read back out of storage is a
  // string until this says otherwise.
  it('accepts every base status', () => {
    for (const s of ['pending', 'planned', 'in_progress', 'done', 'reviewed', 'merged', 'cancelled']) {
      expect(isTodoStatus(s)).toBe(true);
    }
  });

  it('accepts deploy statuses, including the legacy bare one', () => {
    expect(isTodoStatus('deployed')).toBe(true);
    expect(isTodoStatus('deployed:denv_9afc8fcfda8d4651')).toBe(true);
  });

  it('rejects a deploy status that names no environment', () => {
    expect(isTodoStatus('deployed:')).toBe(false);
  });

  it('rejects junk, near-misses and non-strings', () => {
    for (const s of ['garbage', 'Done', 'in progress', '', 'undeployed']) {
      expect(isTodoStatus(s)).toBe(false);
    }
    for (const s of [null, undefined, 42, {}, ['done']]) {
      expect(isTodoStatus(s)).toBe(false);
    }
  });

  // `'toString' in TODO_STATUS_BASE_ORDER` is true through the prototype chain;
  // a membership test written with `in` would make every Object method a status.
  it('is not fooled by Object.prototype members', () => {
    for (const s of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      expect(isTodoStatus(s)).toBe(false);
    }
  });
});

describe('isStagedForDeploy', () => {
  it('stages merged work and lower envs for a later env, never the target or past it', () => {
    expect(isStagedForDeploy('merged', 'prod', envs)).toBe(true);
    expect(isStagedForDeploy('deployed:stg', 'prod', envs)).toBe(true);
    expect(isStagedForDeploy('deployed:prod', 'prod', envs)).toBe(false);
    expect(isStagedForDeploy('deployed:stg', 'stg', envs)).toBe(false);
    expect(isStagedForDeploy('deployed:prod', 'stg', envs)).toBe(false);
  });

  it('does not stage unmerged or cancelled work', () => {
    for (const s of ['pending', 'in_progress', 'needs_review', 'done', 'cancelled']) {
      expect(isStagedForDeploy(s, 'prod', envs)).toBe(false);
    }
  });
});
