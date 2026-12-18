/**
 * Which agent chats are doing something right now — the Agent Chat button's
 * count of active chats (`ChatActivity`).
 *
 * Two facts make a chat active, owned by two services:
 *
 *  - WORKING: `AssistantService` holds the room for the length of a turn,
 *    attended or unattended. It tells the hub on the way in and on the way
 *    out (`setWorking`), so the hub keeps the set — the service's own lock
 *    map is private to it, and asking it would tie this to its construction
 *    order on boot.
 *  - ARMED: `ChatAutomationService` owns the rows. The hub never copies the
 *    counts; it is told that a chat's armed set may have changed
 *    (`armedChanged`) and reads the one number then, so a missed
 *    notification can never leave a stale count behind — the next read is
 *    the database's.
 *
 * Every change that moves a chat's activity is published to the chat's
 * viewers (`chat:activity`), and only when it actually moved: a repeating
 * schedule that fires books a row update but stays armed, and that is not
 * news. `snapshot` is the read a client starts from (and re-reads on
 * reconnect): every chat that is active, keyed by id.
 */
import type { ChatActivity } from '@runhq/server-protocol';

export interface ChatActivityHubDeps {
  /** How many automations this chat has armed now. */
  armedCount: (channelId: string) => number;
  /** Every chat with at least one automation armed, with its count. */
  armedCounts: () => ReadonlyMap<string, number>;
  /** Deliver a chat's new activity to the people who can see that chat. */
  publish: (channelId: string, activity: ChatActivity) => void;
}

export class ChatActivityHub {
  private readonly working = new Set<string>();
  /** What each chat's viewers were last told, so only a real change is published. */
  private readonly published = new Map<string, ChatActivity>();

  constructor(private readonly deps: ChatActivityHubDeps) {}

  /** A turn took the room (`true`) or let it go (`false`). */
  setWorking(channelId: string, working: boolean): void {
    if (working) this.working.add(channelId);
    else this.working.delete(channelId);
    this.announce(channelId);
  }

  /** Something armed, disarmed, spent or deleted an automation of this chat. */
  armedChanged(channelId: string): void {
    this.announce(channelId);
  }

  /** The chat's activity as it stands. */
  of(channelId: string): ChatActivity {
    return { working: this.working.has(channelId), armed: this.deps.armedCount(channelId) };
  }

  /** Every ACTIVE chat — working, armed, or both. An idle chat is absent. */
  snapshot(): Map<string, ChatActivity> {
    const out = new Map<string, ChatActivity>();
    for (const [channelId, armed] of this.deps.armedCounts()) {
      if (armed > 0) out.set(channelId, { working: this.working.has(channelId), armed });
    }
    for (const channelId of this.working) {
      if (!out.has(channelId)) out.set(channelId, { working: true, armed: 0 });
    }
    return out;
  }

  private announce(channelId: string): void {
    try {
      const activity = this.of(channelId);
      // A chat not yet published since boot is always announced: what it was
      // before is not known here (a chat armed at boot that is now disarmed
      // reads idle → idle against a guess, and its viewers would never hear).
      const previous = this.published.get(channelId);
      if (previous && previous.working === activity.working && previous.armed === activity.armed) return;
      this.published.set(channelId, activity);
      this.deps.publish(channelId, activity);
    } catch (err) {
      // Called from inside a turn taking its lock and from automation writes
      // that already committed: a failed read or delivery is logged, and
      // must never abort or undo either.
      console.error(`[ChatActivity] announce failed for ${channelId}:`, err);
    }
  }
}
