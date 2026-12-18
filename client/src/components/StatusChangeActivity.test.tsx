// @vitest-environment jsdom
/**
 * StatusChangeActivity — the ticket log's line for a status change.
 *
 * A deploy now writes one of these on every ticket it promotes, so the line
 * must read as a sentence a human wrote ("Merged → Deployed → production"),
 * not as raw status ids ("merged → deployed:denv_3dafc8…") — and it must keep
 * naming the environment after that environment is renamed or removed from the
 * project, from the snapshot the deploy left on the entry.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { ActivityLogEntry } from '@runhq/server-protocol';
import { StatusChangeActivity } from './StatusChangeActivity';

afterEach(cleanup);

function entry(metadata: Record<string, unknown>): ActivityLogEntry {
  return { id: 'a1', todoId: 't1', type: 'status_change', metadata, createdBy: 'u-ada', createdByName: 'Ada', createdAt: 0 };
}

const ENVS = [{ id: 'denv_prod', name: 'production' }];

describe('StatusChangeActivity', () => {
  it('renders status labels, not ids', () => {
    render(<StatusChangeActivity actor="Ada" entry={entry({ from: 'in_progress', to: 'done' })} environments={ENVS} />);
    expect(screen.getByText(/Ada changed status from/)).toBeTruthy();
    expect(screen.getByText('In Progress')).toBeTruthy();
    expect(screen.getByText('Done')).toBeTruthy();
  });

  it('names the deploy environment a ticket was promoted to', () => {
    render(<StatusChangeActivity actor="Ada" entry={entry({ from: 'merged', to: 'deployed:denv_prod' })} environments={ENVS} />);
    expect(screen.getByText('Merged')).toBeTruthy();
    expect(screen.getByText('Deployed → production')).toBeTruthy();
    expect(screen.queryByText(/denv_prod/)).toBeNull();
  });

  it("falls back to the entry's own environment snapshot when the project no longer has it", () => {
    render(
      <StatusChangeActivity
        actor="Ada"
        entry={entry({ from: 'merged', to: 'deployed:denv_gone', environmentId: 'denv_gone', environmentName: 'staging (old)' })}
        environments={ENVS}
      />,
    );
    expect(screen.getByText('Deployed → staging (old)')).toBeTruthy();
  });

  it('prefers the live environment name over the snapshot when both exist', () => {
    // The environment was renamed after the deploy: show what it is called now.
    render(
      <StatusChangeActivity
        actor="Ada"
        entry={entry({ from: 'merged', to: 'deployed:denv_prod', environmentId: 'denv_prod', environmentName: 'prod (old name)' })}
        environments={ENVS}
      />,
    );
    expect(screen.getByText('Deployed → production')).toBeTruthy();
  });
});
