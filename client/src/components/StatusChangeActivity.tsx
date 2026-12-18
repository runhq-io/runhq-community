import React from 'react';
import type { ActivityLogEntry } from '@runhq/server-protocol';
import { todoStatusMeta, type DeployEnvLite } from './TodoView.constants';

/**
 * The environments a status-change entry's labels resolve against: the
 * project's live deploy config, plus the environment snapshot the entry itself
 * carries when the live config no longer knows that id. A deploy stamps
 * `{environmentId, environmentName}` on every status change it makes, so a
 * ticket promoted to an environment that was later removed still reads
 * "Deployed → staging" rather than a bare "Deployed"; a live entry wins, so a
 * renamed environment shows its current name.
 */
export function statusChangeEnvironments(
  environments: DeployEnvLite[],
  metadata: ActivityLogEntry['metadata'],
): DeployEnvLite[] {
  const id = metadata?.environmentId;
  const name = metadata?.environmentName;
  if (typeof id !== 'string' || typeof name !== 'string') return environments;
  if (environments.some((e) => e.id === id)) return environments;
  return [...environments, { id, name }];
}

/**
 * One ticket-log line for a `status_change` entry: "<actor> changed status
 * from <From> to <To>", with both statuses rendered as their display labels in
 * their lifecycle colours — never as raw ids.
 */
export function StatusChangeActivity({
  actor,
  entry,
  environments,
}: {
  actor: string;
  entry: ActivityLogEntry;
  environments: DeployEnvLite[];
}): React.ReactElement {
  const envs = statusChangeEnvironments(environments, entry.metadata);
  const from = typeof entry.metadata?.from === 'string' ? entry.metadata.from : '';
  const to = typeof entry.metadata?.to === 'string' ? entry.metadata.to : '';
  const fromMeta = todoStatusMeta(from, envs);
  const toMeta = todoStatusMeta(to, envs);
  return (
    <span>
      {actor} changed status from <span className={fromMeta.color}>{fromMeta.label}</span> to{' '}
      <span className={toMeta.color}>{toMeta.label}</span>
    </span>
  );
}
