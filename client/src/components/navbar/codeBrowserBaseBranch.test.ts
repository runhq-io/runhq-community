/**
 * Which branch the Code sub-tab opens on.
 *
 * A review surface that silently opens the wrong branch is a serious defect —
 * a reviewer would sign off on code that isn't the code that ships. The rule is
 * "the project's base branch", and the subtlety is WHERE that gets resolved:
 * the server already folds a project's `baseBranchOverride` into
 * `Project.baseBranch` (`TankService`: `baseBranchOverride ?? githubDefaultBranch`),
 * so the client honours an override by reading that single field.
 *
 * This pins the precedence so the seed can't be "corrected" into consulting
 * `baseBranchOverride` first — which reads as though the client decided it, and
 * would be dead code that can never change the answer.
 */
import { describe, it, expect } from 'vitest';
import type { Project, ProjectGithubLink } from '@runhq/server-protocol';
import { seedCodeRef } from './codeBrowserBaseBranch';

const project = (baseBranch: string | null) => ({ baseBranch }) as Pick<Project, 'baseBranch'>;
const link = (defaultBranch: string) => ({ defaultBranch }) as Pick<ProjectGithubLink, 'defaultBranch'>;

describe('Code sub-tab — which branch it opens', () => {
  it('opens the project’s base branch', () => {
    expect(seedCodeRef(project('main'), link('main'), 'ticket-123')).toBe('main');
  });

  it('HONOURS a base-branch override, which the server has already folded in', () => {
    // A project whose GitHub default is `main` but which is overridden to
    // `develop` reports baseBranch: 'develop'. Opening `main` here would put a
    // reviewer on the wrong branch.
    expect(seedCodeRef(project('develop'), link('main'), 'ticket-123')).toBe('develop');
  });

  it('never opens the workspace’s feature branch when a base branch is known', () => {
    expect(seedCodeRef(project('main'), null, 'ticket-e0000013')).toBe('main');
  });

  it('falls back to the GitHub default when the project has no base branch', () => {
    expect(seedCodeRef(project(null), link('main'), 'ticket-123')).toBe('main');
  });

  it('falls back to the checked-out branch when the project is not linked', () => {
    expect(seedCodeRef(project(null), null, 'my-branch')).toBe('my-branch');
  });

  it('stays unset when nothing is known, so the browser is not mounted refless', () => {
    expect(seedCodeRef(null, null, null)).toBeNull();
  });

  it('CORRECTS an early answer when the authoritative source arrives late', () => {
    // The three sources are independent requests and can land in any order. If
    // the local-branch list wins the race, this first returns the checkout
    // branch — so GitView derives the ref rather than seeding it into state,
    // and the answer must improve once the project resolves.
    expect(seedCodeRef(null, null, 'ticket-e0000013')).toBe('ticket-e0000013');
    expect(seedCodeRef(project('main'), null, 'ticket-e0000013')).toBe('main');
  });
});
