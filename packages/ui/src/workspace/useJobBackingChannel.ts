/**
 * The chat channel behind a job.
 *
 * A job made since backing channels existed names its own (`job.channelId`);
 * that channel, and nothing else, is the job's chat. When the store does not
 * hold it — a private channel the workspace snapshot leaves out, or an
 * ARCHIVED job's, which `/api/init` never carries (`channels=live`) — it is
 * fetched. A reconnect's re-hydrate replaces the store with a snapshot that
 * omits it again, so a successful fetch does not latch: the channel is fetched
 * afresh whenever it goes missing. A failure latches (per channel id) until
 * the next connection — a workspace that was restarting answers then.
 *
 * Only a job WITHOUT a channel id (pre-backing-channel, migrated entities)
 * falls back to guessing: the `ae_ → ch_` id swap, then an agent channel
 * named like the job's agent. That guess must never stand in for a job that
 * names its channel: every job's chat is an agent channel named after the
 * same agent ("claude coder"), so it would show another job's conversation.
 */
import { useEffect, useRef, useState } from 'react';
import type { AgentEntity, Channel, Job } from '@runhq/server-protocol';
import { useChannelStore } from '../stores/channelStore';
import { useConnectionStore } from '../stores/connectionStore';

export interface JobBackingChannel {
  channel: Channel | undefined;
  /** The job names a channel the workspace could not produce. */
  fetchFailed: boolean;
  /** The store holds a workspace snapshot (so a fallback guess had its chance). */
  channelsLoaded: boolean;
}

export function useJobBackingChannel(
  job: Pick<Job, 'channelId' | 'agentId'>,
  agent: Pick<AgentEntity, 'name'> | undefined,
): JobBackingChannel {
  const channelId = job.channelId ?? null;
  const channel = useChannelStore((s) => {
    if (channelId) return s.channels.get(channelId);
    const swappedId = job.agentId?.replace(/^ae_/, 'ch_');
    if (swappedId && s.channels.has(swappedId)) return s.channels.get(swappedId);
    if (agent?.name) {
      for (const ch of s.channels.values()) {
        if (ch.enabledFeatures?.includes('agent') && ch.name === agent.name) return ch;
      }
    }
    return undefined;
  });
  const channelsLoaded = useChannelStore((s) => s.channels.size > 0);
  const connected = useConnectionStore((s) => s.connected);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const inFlight = useRef<string | null>(null);

  // A fresh connection is a fresh chance for a channel that failed.
  useEffect(() => {
    if (connected) setFailedFor(null);
  }, [connected]);

  useEffect(() => {
    // A job that names its channel needs nothing from the snapshot to know
    // what to fetch — waiting for the store to fill would wait forever on a
    // workspace whose snapshot carries no channel at all.
    if (!channelId || channel) return;
    if (failedFor === channelId || inFlight.current === channelId) return;
    inFlight.current = channelId;
    const requested = channelId;
    const done = () => { if (inFlight.current === requested) inFlight.current = null; };
    useChannelStore.getState().fetchChannel(requested).then((fetched) => {
      done();
      if (!fetched) setFailedFor(requested);
    }).catch(() => {
      done();
      setFailedFor(requested);
    });
  }, [channel, channelId, failedFor]);

  return { channel, fetchFailed: !!channelId && failedFor === channelId, channelsLoaded };
}
